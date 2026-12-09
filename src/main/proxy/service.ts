import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { app } from 'electron'
import {
  MULTI_WAN_DEFAULTS,
  sanitizeMultiWan as sanitize,
  type MultiWanSettings,
  type MultiWanState,
  type ProfileOption,
  type UplinkState
} from '../../shared/multiWan'
import type { NetworkInterfaceInfo, NetworkPreferences, ProxyConfig } from '../../shared/types'
import type { NetworkMonitor } from '../network/interfaces'
import { connectThrough } from '../network/routes'
import { reportFailure } from '../reporting'
import { loadSettings, saveSettings } from '../settings'
import { MultiWanProxy, type ProxyDialer } from './multiWanProxy'
import { SystemProxy } from './systemProxy'
import { Scheduler } from './uplinks'
import { addLinks, loadLinks, removeLink } from './xray/links'
import { describe, type Profile } from './xray/profiles'
import { findV2rayNDir, readV2rayN } from './xray/v2rayN'
import { findXray, xrayCandidates, XrayRunner, type Tunnel, type XrayBinary } from './xray/xray'

const ATTEMPT_TIMEOUT_MS = 10_000
const SAMPLE_MS = 1_000

/** The proxy for the rest of the computer, kept in step with the settings and the networks. */
export class MultiWanService {
  private settings: MultiWanSettings = { ...MULTI_WAN_DEFAULTS }
  private preferences: NetworkPreferences = {}
  private readonly scheduler = new Scheduler()
  private readonly systemProxy = new SystemProxy(
    join(app.getPath('userData'), 'system-proxy-backup.json')
  )
  private proxy: MultiWanProxy | null = null
  private error: string | undefined
  private systemProxyError: string | undefined
  private systemProxySupported = false
  private bindingSupported = false
  private rxRate = 0
  private txRate = 0
  /** Applies run one after another, so a quick on-off-on can't leave two proxies. */
  private queue: Promise<void> = Promise.resolve()
  private readonly sampler: NodeJS.Timeout
  private readonly xray = new XrayRunner(join(app.getPath('userData'), 'xray'), () => this.push())
  private xrayBinary: XrayBinary | null = null
  /** What xrayBinary was looked up for, so it is looked up again only when that changes. */
  private xrayLookup = ''
  private v2rayNDir: string | null = null
  private profiles = new Map<string, { option: ProfileOption; profile?: Profile }>()

  constructor(
    private readonly networks: NetworkMonitor,
    bindingSupport: Promise<boolean>,
    private readonly onState: (state: MultiWanState) => void
  ) {
    void bindingSupport.then((supported) => {
      this.bindingSupported = supported
      this.push()
    })
    this.sampler = setInterval(() => this.sample(), SAMPLE_MS)
    this.sampler.unref()
  }

  /** At launch: puts back a system proxy setting a crash left behind, then starts if on. */
  async start(): Promise<void> {
    try {
      if (await this.systemProxy.restoreLeftover()) {
        console.warn('[plexo] put back the system proxy setting the last run left on')
      }
    } catch (error) {
      reportFailure('systemProxy', error)
    }
    this.systemProxySupported = await this.systemProxy.supported()
    await this.reload()
  }

  /** The settings changed (here or in another part of the app, a network's proxy say). */
  reload(): Promise<void> {
    return this.enqueue(async () => {
      const saved = await loadSettings()
      this.settings = sanitize(saved.multiWan)
      this.preferences = saved.networkPreferences ?? {}
      await this.loadProfiles()
      await this.apply()
    })
  }

  /** Reads v2rayN's list and the pasted links again (v2rayN's only if it changed). */
  refreshProfiles(): Promise<void> {
    return this.enqueue(async () => {
      await this.loadProfiles()
      await this.applyTunnels()
    })
  }

  async addLinks(text: string): Promise<{ added: number; errors: string[] }> {
    const result = await addLinks(text)
    await this.refreshProfiles()
    return result
  }

  async removeLink(key: string): Promise<void> {
    await removeLink(key)
    const tunnels = Object.fromEntries(
      Object.entries(this.settings.tunnels).filter(([, k]) => k !== key)
    )
    await this.configure({ tunnels })
  }

  private async loadProfiles(): Promise<void> {
    const profiles = new Map<string, { option: ProfileOption; profile?: Profile }>()
    this.v2rayNDir = findV2rayNDir(this.settings.v2rayNDir)
    if (this.v2rayNDir) {
      try {
        for (const entry of await readV2rayN(this.v2rayNDir)) {
          profiles.set(entry.key, {
            option: {
              key: entry.key,
              name: entry.name,
              detail: entry.profile ? describe(entry.profile) : '',
              source: 'v2rayN',
              ...(entry.unsupported && { unsupported: entry.unsupported })
            },
            profile: entry.profile
          })
        }
      } catch (error) {
        reportFailure('multiWan', error)
      }
    }
    for (const link of await loadLinks().catch(() => [])) {
      profiles.set(link.key, {
        option: {
          key: link.key,
          name: link.profile?.name ?? link.link.slice(0, 32),
          detail: link.profile ? describe(link.profile) : '',
          source: 'link',
          ...(link.unsupported && { unsupported: link.unsupported })
        },
        profile: link.profile
      })
    }
    this.profiles = profiles

    const lookup = `${this.settings.xrayPath}\n${this.v2rayNDir ?? ''}`
    if (lookup !== this.xrayLookup || !this.xrayBinary) {
      this.xrayLookup = lookup
      this.xrayBinary = await findXray(xrayCandidates(this.settings.xrayPath, this.v2rayNDir))
    }
  }

  /** Xray running for exactly the networks that have a profile, while the proxy is on. */
  private async applyTunnels(): Promise<void> {
    const tunnels: Tunnel[] = []
    if (this.proxy) {
      for (const uplink of this.scheduler.list()) {
        const key = this.settings.tunnels[uplink.id]
        const profile = key ? this.profiles.get(key)?.profile : undefined
        const iface = this.networks.find(uplink.id)
        if (!key || !profile || !iface) continue
        tunnels.push({
          networkId: uplink.id,
          device: iface.device,
          localAddress:
            iface.addresses.find((a) => a.family === 4)?.address ?? iface.addresses[0]?.address,
          profileKey: key,
          profile
        })
      }
    }
    await this.xray.apply(this.xrayBinary, tunnels)
  }

  async configure(patch: Partial<MultiWanSettings>): Promise<MultiWanState> {
    await saveSettings({ multiWan: sanitize({ ...this.settings, ...patch }) })
    await this.reload()
    return this.state()
  }

  networksChanged(): void {
    this.syncUplinks()
    this.push()
    // A network that came back, or got a new address, needs its tunnel bound again.
    void this.enqueue(() => this.applyTunnels())
  }

  /** Before quitting: the system setting goes back first, then the proxy stops. */
  shutdown(): Promise<void> {
    clearInterval(this.sampler)
    return this.enqueue(async () => {
      await this.systemProxy.restore().catch((error) => reportFailure('systemProxy', error))
      await this.proxy?.close()
      this.proxy = null
      await this.xray.stop()
    })
  }

  state(): MultiWanState {
    const all = this.networks.current ?? []
    const excluded = new Set(this.settings.excluded)
    const uplinks: UplinkState[] = this.scheduler.list().map((uplink) => {
      const iface = all.find((n) => n.id === uplink.id)
      const preference = this.preferences[uplink.id]
      const tunnelKey = this.settings.tunnels[uplink.id]
      const tunnel = tunnelKey ? this.profiles.get(tunnelKey) : undefined
      // A tunnel replaces the network's own proxy setting.
      const proxy = tunnel ? undefined : upstreamOf(preference?.proxy)
      return {
        id: uplink.id,
        name: preference?.customName?.trim() || iface?.displayName || uplink.id,
        kind: iface?.kind ?? 'other',
        health: uplink.health,
        lastError: uplink.lastError,
        weight: uplink.weight,
        active: uplink.active,
        total: uplink.total,
        failures: uplink.failures,
        rxRate: uplink.rxRate,
        txRate: uplink.txRate,
        rxBytes: uplink.rxBytes,
        txBytes: uplink.txBytes,
        ...(tunnelKey && {
          tunnel: tunnelKey,
          tunnelName: tunnel?.option.name ?? 'Missing config'
        }),
        ...(proxy && {
          via: `${proxy.type} ${proxy.host}:${proxy.port}`,
          viaLoopback: /^(127\.|localhost$|::1$)/i.test(proxy.host)
        })
      }
    })
    return {
      settings: this.settings,
      running: this.proxy !== null,
      error: this.error,
      bindingSupported: this.bindingSupported,
      systemProxy: {
        applied: this.systemProxy.isApplied,
        supported: this.systemProxySupported,
        error: this.systemProxyError
      },
      uplinks,
      excludedNetworks: all
        .filter((n) => excluded.has(n.id))
        .map((n) => ({
          id: n.id,
          name: this.preferences[n.id]?.customName?.trim() || n.displayName
        })),
      rxRate: this.rxRate,
      txRate: this.txRate,
      xray: {
        status: this.xray.status,
        error: this.xray.error,
        ...(this.xrayBinary && { path: this.xrayBinary.path, version: this.xrayBinary.version }),
        ...(this.v2rayNDir && { v2rayNDir: this.v2rayNDir })
      },
      profiles: [...this.profiles.values()].map((p) => p.option)
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task)
    this.queue = run.catch(() => {})
    return run.finally(() => this.push())
  }

  private async apply(): Promise<void> {
    this.syncUplinks()
    this.scheduler.setStickyHosts(this.settings.stickyHosts)
    const { enabled, port, systemProxy } = this.settings

    if (!enabled || (this.proxy && this.proxy.listeningPort !== port)) {
      await this.systemProxy.restore().catch((error) => reportFailure('systemProxy', error))
      await this.proxy?.close()
      this.proxy = null
    }
    this.error = undefined
    if (!enabled) {
      await this.applyTunnels()
      return
    }

    if (!this.proxy) {
      const proxy = new MultiWanProxy({
        scheduler: this.scheduler,
        dialer: this.dialer(),
        pac: () => pacFile(this.settings),
        status: () => this.state(),
        attemptTimeoutMs: ATTEMPT_TIMEOUT_MS
      })
      try {
        await proxy.listen(port)
        this.proxy = proxy
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        this.error =
          code === 'EADDRINUSE'
            ? `Port ${port} is already in use by another program. Choose another port.`
            : (error as Error).message
        return
      }
    }
    await this.applyTunnels()

    this.systemProxyError = undefined
    try {
      if (systemProxy && this.systemProxySupported) {
        await this.systemProxy.apply(`http://127.0.0.1:${port}/proxy.pac`)
      } else if (this.systemProxy.isApplied || !systemProxy) {
        await this.systemProxy.restore()
      }
    } catch (error) {
      this.systemProxyError = (error as Error).message
      reportFailure('systemProxy', error)
    }
  }

  /** The networks the proxy uses: every one connected, less those left out. */
  private syncUplinks(): void {
    const excluded = new Set(this.settings.excluded)
    const usable = (this.networks.current ?? []).filter(
      (n) => !excluded.has(n.id) && n.kind !== 'bridge'
    )
    this.scheduler.sync(usable.map((n) => ({ id: n.id, weight: this.settings.weights[n.id] ?? 1 })))
  }

  private dialer(): ProxyDialer {
    return {
      dial: async (id, host, port, signal) => {
        const iface: NetworkInterfaceInfo | undefined = this.networks.find(id)
        if (!iface) throw new Error('The network is not connected')
        if (this.settings.tunnels[id]) {
          // Never direct for a network meant to be tunnelled: a filtered site would leak out
          // in the clear. The connection fails over to another network instead.
          const tunnelPort = this.xray.portFor(id)
          if (!tunnelPort) throw new Error(this.xray.error ?? 'Its v2ray tunnel is not running')
          return connectThrough(iface, host, port, false, ATTEMPT_TIMEOUT_MS, signal, {
            enabled: true,
            type: 'socks5',
            host: '127.0.0.1',
            port: tunnelPort
          })
        }
        // Through the network's own proxy when it has one: a v2rayNG/v2rayN inbound reached
        // over that network, so each line keeps its own tunnel out.
        return connectThrough(
          iface,
          host,
          port,
          false,
          ATTEMPT_TIMEOUT_MS,
          signal,
          upstreamOf(this.preferences[id]?.proxy)
        )
      },
      direct: (host, port, signal) =>
        new Promise<Socket>((resolve, reject) => {
          const socket = connect({ host, port, signal })
          socket.once('connect', () => {
            socket.off('error', reject)
            resolve(socket)
          })
          socket.once('error', reject)
        })
    }
  }

  private sample(): void {
    if (!this.proxy) return
    const bytes = this.proxy.takeBytes()
    this.scheduler.sample(bytes, SAMPLE_MS / 1000)
    let rx = 0
    let tx = 0
    for (const moved of bytes.values()) {
      rx += moved.rx
      tx += moved.tx
    }
    this.rxRate = rx / (SAMPLE_MS / 1000)
    this.txRate = tx / (SAMPLE_MS / 1000)
    this.push()
  }

  private push(): void {
    this.onState(this.state())
  }
}

function upstreamOf(proxy: ProxyConfig | undefined): ProxyConfig | undefined {
  return proxy?.enabled && proxy.host ? proxy : undefined
}

/** The PAC file the system proxy setting points at: local addresses and the bypass list go
 * direct; the rest through the proxy, or direct when it can't be reached (Plexo not running). */
export function pacFile(settings: MultiWanSettings): string {
  const bypass = JSON.stringify(settings.bypassHosts.map((h) => h.replace(/^\*\./, '')))
  return `// Plexo Multi-WAN proxy
function FindProxyForURL(url, host) {
  host = host.toLowerCase();
  if (isPlainHostName(host) || host === "localhost" || dnsDomainIs(host, ".local") ||
      host === "::1" || host === "[::1]" ||
      /^(127|10)\\./.test(host) || /^192\\.168\\./.test(host) || /^169\\.254\\./.test(host) ||
      /^172\\.(1[6-9]|2[0-9]|3[01])\\./.test(host)) {
    return "DIRECT";
  }
  var bypass = ${bypass};
  for (var i = 0; i < bypass.length; i++) {
    if (host === bypass[i] || dnsDomainIs(host, "." + bypass[i])) return "DIRECT";
  }
  return "PROXY 127.0.0.1:${settings.port}; DIRECT";
}
`
}
