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
}

export const MULTI_WAN_DEFAULTS: MultiWanSettings = {
  enabled: false,
  port: 18_808,
  systemProxy: false,
  excluded: [],
  weights: {},
  stickyHosts: [],
  bypassHosts: []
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
    bypassHosts: hostList(v.bypassHosts)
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
}
