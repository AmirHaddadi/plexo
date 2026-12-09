import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { customProfile, type LinkProfile, type Profile } from './profiles'

/**
 * v2rayN's server list, read straight from its database (read-only), so the configs set up
 * there are the ones offered here: nothing to copy across, and nothing secret stored twice.
 */

export interface V2rayNEntry {
  /** "v2rayn:<IndexId>". */
  key: string
  name: string
  profile?: Profile
  /** Why it can't be used here, when it can't. */
  unsupported?: string
}

/** Where v2rayN keeps its data on each OS; on Windows it is portable, so it has to be chosen. */
export function v2rayNDirCandidates(): string[] {
  const home = homedir()
  const dirs: string[] = []
  if (process.platform === 'linux') {
    dirs.push(join(process.env.XDG_DATA_HOME || join(home, '.local/share'), 'v2rayN'))
    dirs.push('/opt/v2rayN')
  } else if (process.platform === 'darwin') {
    dirs.push(join(home, 'Library/Application Support/v2rayN'))
  } else if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    dirs.push(join(process.env.LOCALAPPDATA, 'v2rayN'))
  }
  return dirs
}

export function databaseIn(dir: string): string {
  return join(dir, 'guiConfigs', 'guiNDB.db')
}

export function findV2rayNDir(chosen: string): string | null {
  for (const dir of chosen ? [chosen] : v2rayNDirCandidates()) {
    if (existsSync(databaseIn(dir))) return dir
  }
  return null
}

/** v2rayN's EConfigType. */
const CONFIG_TYPES: Record<number, string> = {
  1: 'vmess',
  2: 'custom',
  3: 'shadowsocks',
  4: 'socks',
  5: 'vless',
  6: 'trojan',
  7: 'hysteria2',
  8: 'tuic',
  9: 'wireguard',
  10: 'http',
  11: 'anytls'
}

type Row = Record<string, string | number | null>

function json(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || value === '') return {}
  try {
    const parsed = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

/** The first of `values` that is a non-empty string. */
function pick(...values: unknown[]): string | undefined {
  for (const value of values) if (typeof value === 'string' && value !== '') return value
  return undefined
}

/** One of v2rayN's rows as a profile. Newer versions keep protocol and transport details in
 * ProtoExtra/TransportExtra; older ones in columns of their own, read as a fallback. */
export function profileFromRow(row: Row): LinkProfile {
  const type = CONFIG_TYPES[Number(row.ConfigType)]
  const proto = json(row.ProtoExtra)
  const transport = json(row.TransportExtra)
  const network = pick(row.Network) ?? 'raw'
  const grpc = network === 'grpc'
  const protocol = type as LinkProfile['protocol']
  return {
    kind: 'link',
    protocol,
    name: pick(row.Remarks) ?? String(row.Address),
    address: String(row.Address ?? ''),
    port: Number(row.Port),
    secret: pick(row.Password, row.Id) ?? '',
    user: pick(row.Username, protocol === 'socks' || protocol === 'http' ? row.Security : null),
    flow: pick(proto.Flow, row.Flow),
    cipher:
      protocol === 'vless'
        ? (pick(proto.VlessEncryption, row.Security) ?? 'none')
        : protocol === 'vmess'
          ? (pick(proto.VmessSecurity, row.Security) ?? 'auto')
          : protocol === 'shadowsocks'
            ? pick(proto.SsMethod, row.Security)
            : undefined,
    alterId: Number(proto.AlterId ?? row.AlterId) || 0,
    network: network === 'tcp' ? 'raw' : network,
    headerType: pick(transport.RawHeaderType, transport.KcpHeaderType, row.HeaderType),
    host: pick(transport.Host, row.RequestHost),
    path: pick(grpc ? transport.GrpcServiceName : undefined, transport.Path, row.Path),
    mode: pick(transport.GrpcMode, transport.XhttpMode, grpc ? row.HeaderType : undefined),
    security: pick(row.StreamSecurity) ?? '',
    sni: pick(row.Sni),
    alpn: pick(row.Alpn)
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    fingerprint: pick(row.Fingerprint),
    publicKey: pick(row.PublicKey),
    shortId: pick(row.ShortId),
    spiderX: pick(row.SpiderX),
    allowInsecure: String(row.AllowInsecure).toLowerCase() === 'true'
  }
}

let cache: { dir: string; mtimeMs: number; entries: V2rayNEntry[] } | null = null

/** Every server in v2rayN's list, in its order; read again only when the database changed. */
export async function readV2rayN(dir: string): Promise<V2rayNEntry[]> {
  const path = databaseIn(dir)
  const { mtimeMs } = await stat(path)
  if (cache?.dir === dir && cache.mtimeMs === mtimeMs) return cache.entries

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path, { readOnly: true })
  let rows: Row[]
  let order: Map<string, number>
  try {
    rows = db.prepare('SELECT * FROM ProfileItem').all() as Row[]
    order = new Map(
      (db.prepare('SELECT IndexId, Sort FROM ProfileExItem').all() as Row[]).map((r) => [
        String(r.IndexId),
        Number(r.Sort) || 0
      ])
    )
  } finally {
    db.close()
  }
  rows.sort((a, b) => (order.get(String(a.IndexId)) ?? 0) - (order.get(String(b.IndexId)) ?? 0))

  const entries: V2rayNEntry[] = []
  for (const row of rows) {
    const key = `v2rayn:${String(row.IndexId)}`
    const name = pick(row.Remarks) ?? String(row.Address)
    const type = CONFIG_TYPES[Number(row.ConfigType)] ?? `type ${String(row.ConfigType)}`
    try {
      if (type === 'custom') {
        const file = join(dir, 'guiConfigs', String(row.Address))
        const config = JSON.parse(await readFile(file, 'utf8'))
        entries.push({ key, name, profile: customProfile(name, config) })
      } else if (['vless', 'vmess', 'trojan', 'shadowsocks', 'socks', 'http'].includes(type)) {
        entries.push({ key, name, profile: profileFromRow(row) })
      } else {
        entries.push({ key, name, unsupported: `${type} isn't supported yet` })
      }
    } catch (error) {
      entries.push({ key, name, unsupported: (error as Error).message })
    }
  }
  cache = { dir, mtimeMs, entries }
  return entries
}
