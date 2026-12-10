import { createHash } from 'node:crypto'

/**
 * v2ray/Xray server configs ("profiles"), from share links (vless://, vmess://, trojan://, ss://,
 * socks://, http://, or a base64 subscription of them) or from v2rayN's own list, turned into
 * the Xray outbound that reaches each one.
 */

export type ProfileProtocol = 'vless' | 'vmess' | 'trojan' | 'shadowsocks' | 'socks' | 'http'

/** One server, as a share link describes it. */
export interface LinkProfile {
  kind: 'link'
  protocol: ProfileProtocol
  name: string
  address: string
  port: number
  /** vless/vmess: the UUID. trojan/shadowsocks/socks/http: the password. */
  secret: string
  /** socks/http: the username. */
  user?: string
  /** vless: flow (xtls-rprx-vision); trojan too. */
  flow?: string
  /** vless: encryption ("none", or a VLESS Encryption key). vmess: the cipher. ss: the method. */
  cipher?: string
  alterId?: number
  /** raw (tcp), ws, grpc, httpupgrade, xhttp, kcp, h2. */
  network: string
  headerType?: string
  host?: string
  path?: string
  /** grpc: multi; xhttp: auto, packet-up, stream-up, stream-one. */
  mode?: string
  /** '', tls or reality. */
  security: string
  sni?: string
  alpn?: string[]
  fingerprint?: string
  publicKey?: string
  shortId?: string
  spiderX?: string
  allowInsecure?: boolean
}

/** A full Xray config written by hand (v2rayN's "Custom" profiles): the outbound that carries
 * the traffic is taken from it, with any outbounds it dials through. */
export interface CustomProfile {
  kind: 'custom'
  name: string
  /** Outbounds by tag, the first being the one traffic goes to. */
  outbounds: XrayOutbound[]
}

export type Profile = LinkProfile | CustomProfile

export type XrayOutbound = Record<string, unknown> & { tag?: string; protocol?: string }

/** A short, stable name for a link: the same link pasted twice is one profile. */
export function linkKey(link: string): string {
  return `link:${createHash('sha256').update(link.trim()).digest('hex').slice(0, 16)}`
}

export function describe(profile: Profile): string {
  if (profile.kind === 'custom') {
    const first = profile.outbounds[0]
    return `custom · ${String(first?.protocol ?? '?')}`
  }
  return [profile.protocol, profile.network, profile.security].filter(Boolean).join(' · ')
}

// ── Share links ──

function decodeBase64(text: string): string {
  const normal = text.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '')
  return Buffer.from(normal, 'base64').toString('utf8')
}

/** Links in `text`, one a line; a base64 subscription body is decoded first. */
export function splitLinks(text: string): string[] {
  let body = text.trim()
  if (body && !body.includes('://')) {
    try {
      const decoded = decodeBase64(body)
      if (decoded.includes('://')) body = decoded
    } catch {
      // Not base64: parsed as it is, and reported as unrecognised.
    }
  }
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

function portOf(value: string | number | undefined): number {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port')
  return port
}

function list(value: string | undefined | null): string[] | undefined {
  const items = (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length ? items : undefined
}

function optional(value: string | null | undefined): string | undefined {
  return value == null || value === '' ? undefined : value
}

/** vless:// and trojan://, which share the query parameters of the de-facto standard
 * (XTLS/Xray-core#716). */
function fromUrlLink(link: string, protocol: 'vless' | 'trojan'): LinkProfile {
  const url = new URL(link)
  const q = url.searchParams
  const network = q.get('type') || 'tcp'
  return {
    kind: 'link',
    protocol,
    name: decodeURIComponent(url.hash.slice(1)) || url.hostname,
    address: url.hostname.replace(/^\[|\]$/g, ''),
    port: portOf(url.port || 443),
    secret: decodeURIComponent(url.username),
    flow: optional(q.get('flow')),
    cipher: protocol === 'vless' ? q.get('encryption') || 'none' : undefined,
    network: network === 'tcp' ? 'raw' : network,
    headerType: optional(q.get('headerType')),
    host: optional(q.get('host')),
    path: optional(network === 'grpc' ? (q.get('serviceName') ?? q.get('path')) : q.get('path')),
    mode: optional(q.get('mode')),
    security: q.get('security') ?? (protocol === 'trojan' ? 'tls' : ''),
    sni: optional(q.get('sni') ?? q.get('peer')),
    alpn: list(q.get('alpn')),
    fingerprint: optional(q.get('fp')),
    publicKey: optional(q.get('pbk')),
    shortId: optional(q.get('sid')),
    spiderX: optional(q.get('spx')),
    allowInsecure: q.get('allowInsecure') === '1' || q.get('insecure') === '1'
  }
}

/** vmess:// is base64 of v2rayN's JSON. */
function fromVmess(link: string): LinkProfile {
  const json = JSON.parse(decodeBase64(link.slice('vmess://'.length))) as Record<string, unknown>
  const s = (key: string): string | undefined =>
    optional(json[key] == null ? '' : String(json[key]))
  const network = s('net') ?? 'tcp'
  return {
    kind: 'link',
    protocol: 'vmess',
    name: s('ps') ?? String(json.add),
    address: String(json.add ?? ''),
    port: portOf(s('port')),
    secret: s('id') ?? '',
    alterId: Number(json.aid) || 0,
    cipher: s('scy') ?? 'auto',
    network: network === 'tcp' ? 'raw' : network,
    headerType: s('type'),
    host: s('host'),
    path: s('path'),
    security: s('tls') ?? '',
    sni: s('sni'),
    alpn: list(s('alpn')),
    fingerprint: s('fp')
  }
}

/** ss:// in SIP002 (ss://base64(method:password)@host:port#name) or the older all-base64
 * form (ss://base64(method:password@host:port)#name). */
function fromShadowsocks(link: string): LinkProfile {
  const [body, hash = ''] = link.slice('ss://'.length).split('#')
  let userInfo: string
  let hostPort: string
  if (body.includes('@')) {
    const at = body.lastIndexOf('@')
    const raw = decodeURIComponent(body.slice(0, at))
    userInfo = raw.includes(':') ? raw : decodeBase64(raw)
    hostPort = body.slice(at + 1).split(/[/?]/)[0]
  } else {
    const decoded = decodeBase64(body.split(/[/?]/)[0])
    const at = decoded.lastIndexOf('@')
    userInfo = decoded.slice(0, at)
    hostPort = decoded.slice(at + 1)
  }
  if (/[?&]plugin=/.test(body)) throw new Error('Shadowsocks plugins are not supported')
  const colon = userInfo.indexOf(':')
  const url = new URL(`ss://x@${hostPort}`)
  return {
    kind: 'link',
    protocol: 'shadowsocks',
    name: decodeURIComponent(hash) || url.hostname,
    address: url.hostname.replace(/^\[|\]$/g, ''),
    port: portOf(url.port),
    cipher: userInfo.slice(0, colon),
    secret: userInfo.slice(colon + 1),
    network: 'raw',
    security: ''
  }
}

/** socks:// and http:// proxies: user:pass in the clear, or base64 as v2rayN writes it. */
function fromPlainProxy(link: string, protocol: 'socks' | 'http'): LinkProfile {
  const url = new URL(link.replace(/^socks5?:\/\//, 'http://').replace(/^https?:\/\//, 'http://'))
  let user = decodeURIComponent(url.username)
  let secret = decodeURIComponent(url.password)
  if (user && !secret) {
    try {
      const decoded = decodeBase64(user)
      if (decoded.includes(':'))
        [user, secret] = [decoded.split(':')[0], decoded.slice(decoded.indexOf(':') + 1)]
    } catch {
      // A plain username with no password.
    }
  }
  return {
    kind: 'link',
    protocol,
    name: decodeURIComponent(url.hash.slice(1)) || url.hostname,
    address: url.hostname.replace(/^\[|\]$/g, ''),
    port: portOf(url.port || (protocol === 'http' ? 80 : 1080)),
    user: optional(user),
    secret,
    network: 'raw',
    security: ''
  }
}

export function parseLink(link: string): LinkProfile {
  const scheme = /^([a-z0-9]+):\/\//i.exec(link)?.[1]?.toLowerCase()
  switch (scheme) {
    case 'vless':
      return fromUrlLink(link, 'vless')
    case 'trojan':
      return fromUrlLink(link, 'trojan')
    case 'vmess':
      return fromVmess(link)
    case 'ss':
      return fromShadowsocks(link)
    case 'socks':
    case 'socks5':
      return fromPlainProxy(link, 'socks')
    case 'http':
    case 'https':
      return fromPlainProxy(link, 'http')
    default:
      throw new Error(`Unsupported link type: ${scheme ?? 'none'}`)
  }
}

// ── Xray outbounds ──

/** The request v2rayN sends for a raw (TCP) transport with an "http" header: the Host and path
 * are what the server expects to see. */
function httpHeader(host: string | undefined, path: string | undefined): Record<string, unknown> {
  return {
    type: 'http',
    request: {
      version: '1.1',
      method: 'GET',
      path: list(path) ?? ['/'],
      headers: {
        Host: list(host) ?? [],
        'User-Agent': [
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        ],
        'Accept-Encoding': ['gzip, deflate'],
        Connection: ['keep-alive'],
        Pragma: 'no-cache'
      }
    }
  }
}

function streamSettings(p: LinkProfile): Record<string, unknown> {
  const stream: Record<string, unknown> = { network: p.network }
  switch (p.network) {
    case 'raw':
    case 'tcp':
      if (p.headerType === 'http') stream.rawSettings = { header: httpHeader(p.host, p.path) }
      break
    case 'ws':
      stream.wsSettings = { path: p.path ?? '/', ...(p.host && { host: p.host }) }
      break
    case 'httpupgrade':
      stream.httpupgradeSettings = { path: p.path ?? '/', ...(p.host && { host: p.host }) }
      break
    case 'xhttp':
    case 'splithttp':
      stream.network = 'xhttp'
      stream.xhttpSettings = {
        path: p.path ?? '/',
        ...(p.host && { host: p.host }),
        ...(p.mode && { mode: p.mode })
      }
      break
    case 'grpc':
      stream.grpcSettings = {
        serviceName: p.path ?? '',
        multiMode: p.mode === 'multi',
        ...(p.host && { authority: p.host })
      }
      break
    case 'kcp':
      stream.kcpSettings = {
        header: { type: p.headerType ?? 'none' },
        ...(p.path && { seed: p.path })
      }
      break
    case 'h2':
    case 'http':
      // Xray folded HTTP/2 into xhttp; an old h2 link still works as xhttp over TLS.
      stream.network = 'xhttp'
      stream.xhttpSettings = { path: p.path ?? '/', ...(p.host && { host: p.host }) }
      break
    default:
      throw new Error(`Unsupported transport: ${p.network}`)
  }
  if (p.security === 'tls') {
    stream.security = 'tls'
    stream.tlsSettings = {
      serverName: p.sni ?? p.host?.split(',')[0] ?? p.address,
      ...(p.alpn && { alpn: p.alpn }),
      ...(p.fingerprint && { fingerprint: p.fingerprint }),
      ...(p.allowInsecure && { allowInsecure: true })
    }
  } else if (p.security === 'reality') {
    stream.security = 'reality'
    stream.realitySettings = {
      serverName: p.sni ?? '',
      fingerprint: p.fingerprint ?? 'chrome',
      publicKey: p.publicKey ?? '',
      shortId: p.shortId ?? '',
      spiderX: p.spiderX ?? ''
    }
  } else if (p.security && p.security !== 'none') {
    throw new Error(`Unsupported security: ${p.security}`)
  }
  return stream
}

function linkOutbound(p: LinkProfile): XrayOutbound {
  switch (p.protocol) {
    case 'vless':
      return {
        protocol: 'vless',
        settings: {
          vnext: [
            {
              address: p.address,
              port: p.port,
              users: [
                {
                  id: p.secret,
                  encryption: p.cipher || 'none',
                  ...(p.flow && { flow: p.flow }),
                  level: 0
                }
              ]
            }
          ]
        },
        streamSettings: streamSettings(p)
      }
    case 'vmess':
      return {
        protocol: 'vmess',
        settings: {
          vnext: [
            {
              address: p.address,
              port: p.port,
              users: [
                { id: p.secret, alterId: p.alterId ?? 0, security: p.cipher ?? 'auto', level: 0 }
              ]
            }
          ]
        },
        streamSettings: streamSettings(p)
      }
    case 'trojan':
      return {
        protocol: 'trojan',
        settings: {
          servers: [
            {
              address: p.address,
              port: p.port,
              password: p.secret,
              ...(p.flow && { flow: p.flow })
            }
          ]
        },
        streamSettings: streamSettings(p)
      }
    case 'shadowsocks':
      return {
        protocol: 'shadowsocks',
        settings: {
          servers: [{ address: p.address, port: p.port, method: p.cipher, password: p.secret }]
        },
        streamSettings: streamSettings(p)
      }
    case 'socks':
    case 'http':
      return {
        protocol: p.protocol,
        settings: {
          servers: [
            {
              address: p.address,
              port: p.port,
              ...(p.user && { users: [{ user: p.user, pass: p.secret }] })
            }
          ]
        }
      }
  }
}

const SOCKOPT_REFS = ['dialerProxy'] as const

/**
 * The outbounds that carry one network's traffic through `profile`, their tags made unique
 * with `suffix`, each bound to `device` (and its address): the first is the one to route to.
 * A custom config's outbound that dials through another (a fragment chain, say) brings that
 * one along.
 */
export function outboundsFor(
  profile: Profile,
  suffix: string,
  device: string,
  localAddress: string | undefined
): XrayOutbound[] {
  const bind = (outbound: XrayOutbound): XrayOutbound => {
    const stream = (outbound.streamSettings ?? {}) as Record<string, unknown>
    const sockopt = (stream.sockopt ?? {}) as Record<string, unknown>
    return {
      ...outbound,
      ...(localAddress && !sockopt.dialerProxy && { sendThrough: localAddress }),
      streamSettings: { ...stream, sockopt: { ...sockopt, interface: device } }
    }
  }

  if (profile.kind === 'link') return [bind({ ...linkOutbound(profile), tag: `proxy${suffix}` })]

  const byTag = new Map(profile.outbounds.map((o) => [o.tag, o]))
  const first = profile.outbounds[0]
  if (!first) throw new Error('The config has no outbound')
  const needed: XrayOutbound[] = []
  const visit = (outbound: XrayOutbound): void => {
    if (needed.includes(outbound)) return
    needed.push(outbound)
    const sockopt = ((outbound.streamSettings as Record<string, unknown> | undefined)?.sockopt ??
      {}) as Record<string, unknown>
    const proxySettings = outbound.proxySettings as { tag?: string } | undefined
    for (const ref of [...SOCKOPT_REFS.map((k) => sockopt[k]), proxySettings?.tag]) {
      if (typeof ref !== 'string') continue
      const target = byTag.get(ref)
      if (!target) throw new Error(`The config's outbound refers to a missing one: ${ref}`)
      visit(target)
    }
  }
  visit(first)

  const rename = (tag: unknown): string => `${String(tag ?? 'proxy')}${suffix}`
  return needed.map((outbound) => {
    const copy = structuredClone(outbound)
    copy.tag = rename(outbound.tag)
    const stream = copy.streamSettings as Record<string, unknown> | undefined
    const sockopt = stream?.sockopt as Record<string, unknown> | undefined
    if (sockopt)
      for (const k of SOCKOPT_REFS)
        if (typeof sockopt[k] === 'string') sockopt[k] = rename(sockopt[k])
    const proxySettings = copy.proxySettings as { tag?: string } | undefined
    if (proxySettings?.tag) proxySettings.tag = rename(proxySettings.tag)
    return bind(copy)
  })
}

/** The outbound a hand-written config sends its traffic to: the one tagged "proxy", else the
 * first that isn't direct, blocked or DNS. */
export function customProfile(name: string, config: unknown): CustomProfile {
  const outbounds = ((config as { outbounds?: unknown })?.outbounds ?? []) as XrayOutbound[]
  if (!Array.isArray(outbounds) || outbounds.length === 0) {
    throw new Error('The config has no outbounds')
  }
  const main =
    outbounds.find((o) => o.tag === 'proxy') ??
    outbounds.find((o) => !['freedom', 'blackhole', 'dns'].includes(String(o.protocol)))
  if (!main) throw new Error('The config has no proxy outbound')
  return { kind: 'custom', name, outbounds: [main, ...outbounds.filter((o) => o !== main)] }
}
