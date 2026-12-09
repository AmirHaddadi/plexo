/** The Multi-WAN proxy (see main/proxy): one local HTTP + SOCKS5 proxy that spreads every
 * connection a program opens over all the computer's networks, so programs other than Plexo's
 * own downloader (browsers, Telegram, other apps) get the networks' speeds combined. */

export interface MultiWanSettings {
  enabled: boolean
  /** One port on 127.0.0.1 answers HTTP (CONNECT and plain), SOCKS5 and the PAC file. */
  port: number
  /** Points the operating system's proxy setting at the PAC file while the proxy runs. */
  systemProxy: boolean
  /** Network ids left out of the proxy. */
  excluded: string[]
  /** Relative share of new connections per network id, 1–10; unset is 1. */
  weights: Record<string, number>
  /** Hosts (and their subdomains) that always leave through the same network for a while:
   * sites that sign a session out when its address changes (banks, some logins). */
  stickyHosts: string[]
  /** Hosts the PAC file sends direct, past the proxy. Local addresses always go direct. */
  bypassHosts: string[]
  /** The v2ray profile each network's share goes through, by network id: a ProfileOption key.
   * A network with none goes out directly (or through its own proxy setting). */
  tunnels: Record<string, string>
  /** The xray executable; '' finds it (inside v2rayN, or on the PATH). */
  xrayPath: string
  /** v2rayN's data folder; '' finds it where v2rayN keeps it. */
  v2rayNDir: string
}

/** A v2ray server a network can be tunnelled through. */
export interface ProfileOption {
  /** "v2rayn:<id>" for v2rayN's own, "link:<hash>" for a pasted link. */
  key: string
  name: string
  /** "vless · ws · tls". */
  detail: string
  source: 'v2rayN' | 'link'
  /** Why it can't be used, when it can't. */
  unsupported?: string
}

export interface XrayState {
  status: 'off' | 'starting' | 'running' | 'error'
  /** The xray found, and its version. */
  path?: string
  version?: string
  error?: string
  /** v2rayN's folder, when found. */
  v2rayNDir?: string
}

export const MULTI_WAN_DEFAULTS: MultiWanSettings = {
  enabled: false,
  port: 18_808,
  systemProxy: false,
  excluded: [],
  weights: {},
  stickyHosts: [],
  bypassHosts: [],
  tunnels: {},
  xrayPath: '',
  v2rayNDir: ''
}

const HOST_PATTERN = /^(\*\.)?[a-z0-9.-]+$/i

function hostList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value
        .filter((h): h is string => typeof h === 'string')
        .map((h) => h.trim().toLowerCase())
        .filter((h) => h.length <= 253 && HOST_PATTERN.test(h))
    )
  ]
}

function tunnelMap(value: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (typeof value !== 'object' || value === null) return result
  for (const [id, key] of Object.entries(value)) {
    if (typeof key === 'string' && /^(v2rayn|link):[\w-]{1,80}$/.test(key)) result[id] = key
  }
  return result
}

/** Every field checked on its own, as settings.ts does: the file may be hand-edited. */
export function sanitizeMultiWan(value: unknown): MultiWanSettings {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const port =
    Number.isInteger(v.port) && (v.port as number) >= 1024 && (v.port as number) <= 65535
      ? (v.port as number)
      : MULTI_WAN_DEFAULTS.port
  const weights: Record<string, number> = {}
  if (typeof v.weights === 'object' && v.weights !== null) {
    for (const [id, weight] of Object.entries(v.weights)) {
      if (Number.isInteger(weight) && weight >= 1 && weight <= 10 && weight !== 1) {
        weights[id] = weight
      }
    }
  }
  return {
    enabled: v.enabled === true,
    port,
    systemProxy: v.systemProxy === true,
    excluded: Array.isArray(v.excluded)
      ? [...new Set(v.excluded.filter((id): id is string => typeof id === 'string'))]
      : [],
    weights,
    stickyHosts: hostList(v.stickyHosts),
    bypassHosts: hostList(v.bypassHosts),
    tunnels: tunnelMap(v.tunnels),
    xrayPath: typeof v.xrayPath === 'string' ? v.xrayPath.trim() : '',
    v2rayNDir: typeof v.v2rayNDir === 'string' ? v.v2rayNDir.trim() : ''
  }
}

export type UplinkHealth = 'up' | 'down' | 'probing'

export interface UplinkState {
  /** A NetworkInterfaceInfo id. */
  id: string
  name: string
  kind: string
  health: UplinkHealth
  /** Why it is down, when it is. */
  lastError?: string
  weight: number
  /** Connections open through it now. */
  active: number
  /** Connections it has carried since the proxy started. */
  total: number
  failures: number
  /** Bytes a second, received / sent, over the last second. */
  rxRate: number
  txRate: number
  rxBytes: number
  txBytes: number
  /** The v2ray profile its share goes through (a ProfileOption key), and its name. */
  tunnel?: string
  tunnelName?: string
  /** "socks5 192.168.42.129:10808" when the network's traffic goes through its proxy
   * (a v2rayNG/v2rayN inbound, say). */
  via?: string
  /** Its upstream proxy is on this computer, so the traffic it carries leaves by whatever
   * route that program takes, not necessarily this network. */
  viaLoopback?: boolean
}

export interface MultiWanState {
  settings: MultiWanSettings
  running: boolean
  /** Why it isn't, when it should be (the port is taken, say). */
  error?: string
  /** Each network can carry its own connections (see network/deviceBinding.ts). Without it
   * every connection leaves by the default route, and nothing is combined. */
  bindingSupported: boolean
  systemProxy: { applied: boolean; supported: boolean; error?: string }
  uplinks: UplinkState[]
  /** Networks on the computer the proxy is not using (left out by the user). */
  excludedNetworks: { id: string; name: string }[]
  rxRate: number
  txRate: number
  xray: XrayState
  profiles: ProfileOption[]
}
