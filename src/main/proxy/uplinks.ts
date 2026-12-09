import type { UplinkHealth } from '../../shared/multiWan'

/** A network the proxy can send connections out of, and how it has been doing. */
export interface Uplink {
  id: string
  /** Relative share of new connections the user gave it. */
  weight: number
  health: UplinkHealth
  /** When a network that went down may be tried again. */
  retryAt: number
  /** Consecutive failures that were its fault (see Scheduler.settle). */
  strikes: number
  /** How long it waits after its next fall, doubling up to COOLDOWN_MAX_MS. */
  cooldownMs: number
  lastError?: string
  active: number
  total: number
  failures: number
  rxBytes: number
  txBytes: number
  rxRate: number
  txRate: number
  /** Peak receive rate, decaying slowly: how much it can take, to share connections by. */
  capacity: number
}

/** Failures in a row before a network is taken out of the rotation. */
const STRIKES_TO_DOWN = 2
const COOLDOWN_MIN_MS = 5_000
const COOLDOWN_MAX_MS = 60_000
/** Per second, how much of its peak a network's measured capacity keeps. */
const CAPACITY_DECAY = 0.97
/** A sticky host stays on its network this long after its last connection. */
const STICKY_TTL_MS = 10 * 60_000

export function newUplink(id: string, weight = 1): Uplink {
  return {
    id,
    weight,
    health: 'up',
    retryAt: 0,
    strikes: 0,
    cooldownMs: COOLDOWN_MIN_MS,
    active: 0,
    total: 0,
    failures: 0,
    rxBytes: 0,
    txBytes: 0,
    rxRate: 0,
    txRate: 0,
    capacity: 0
  }
}

/** `host` is `pattern` or one of its subdomains. */
export function hostMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  const p = pattern
    .toLowerCase()
    .trim()
    .replace(/^\*?\./, '')
  return p !== '' && (h === p || h.endsWith(`.${p}`))
}

/**
 * Picks the network for each new connection: the one with the fewest open connections for its
 * share, a share being the user's weight times what the network has shown it can carry. A
 * network whose connections fail is rested and tried again later, so a line that drops or
 * stalls stops getting new connections within a couple of attempts, and gets them back once it
 * works again.
 */
export class Scheduler {
  private readonly uplinks = new Map<string, Uplink>()
  private readonly sticky = new Map<string, { id: string; until: number }>()
  private stickyHosts: string[] = []

  constructor(private readonly now: () => number = Date.now) {}

  /** The networks to use, in their current weights; others are forgotten. */
  sync(networks: { id: string; weight: number }[]): void {
    const ids = new Set(networks.map((n) => n.id))
    for (const id of this.uplinks.keys()) if (!ids.has(id)) this.uplinks.delete(id)
    for (const { id, weight } of networks) {
      const existing = this.uplinks.get(id)
      if (existing) existing.weight = weight
      else this.uplinks.set(id, newUplink(id, weight))
    }
  }

  setStickyHosts(hosts: string[]): void {
    this.stickyHosts = hosts.filter((h) => h.trim() !== '')
    this.sticky.clear()
  }

  list(): Uplink[] {
    return [...this.uplinks.values()]
  }

  get(id: string): Uplink | undefined {
    return this.uplinks.get(id)
  }

  /** The networks to try for a connection to `host`, best first; empty when there are none.
   * Networks that are resting come last, as a last resort: a dropped line may already be back
   * when the others can't connect either. */
  order(host: string): Uplink[] {
    const now = this.now()
    for (const uplink of this.uplinks.values()) {
      if (uplink.health === 'down' && now >= uplink.retryAt) uplink.health = 'probing'
    }
    const all = this.list()
    const pool = all.filter((u) => u.health !== 'down')
    const resting = all.filter((u) => u.health === 'down').sort((a, b) => a.retryAt - b.retryAt)
    const capacities = pool.map((u) => u.capacity).filter((c) => c > 0)
    // Until a network has been measured it counts as carrying as much as the best one.
    const best = capacities.length > 0 ? Math.max(...capacities) : 1
    // Measured capacity only tilts the share, between half and all of the weight: a network
    // given fewer connections also measures slower, and letting that decide outright would
    // starve it.
    const share = (u: Uplink): number =>
      u.weight * (0.5 + 0.5 * Math.min(1, (u.capacity > 0 ? u.capacity : best) / best))
    const load = (u: Uplink): number => (u.active + 1) / share(u)
    const ranked = [...pool].sort(
      (a, b) =>
        // A network being tried again takes one connection at a time.
        Number(a.health === 'probing' && a.active > 0) -
          Number(b.health === 'probing' && b.active > 0) ||
        load(a) - load(b) ||
        a.total - b.total
    )

    if (this.stickyHosts.some((pattern) => hostMatches(host, pattern))) {
      const key = host.toLowerCase()
      const pinned = this.sticky.get(key)
      const uplink = pinned && pinned.until > now ? this.uplinks.get(pinned.id) : undefined
      if (uplink && uplink.health !== 'down') {
        return [uplink, ...ranked.filter((u) => u !== uplink), ...resting]
      }
    }
    return [...ranked, ...resting]
  }

  /** A connection on `uplink` has started connecting. */
  opened(uplink: Uplink): void {
    uplink.active++
    uplink.total++
  }

  closed(uplink: Uplink): void {
    uplink.active = Math.max(0, uplink.active - 1)
  }

  /**
   * How one connection's attempts went: `failed` are the networks that couldn't reach the host
   * (with why), `winner` the one that did, if any. A failure only counts against a network when
   * another one got through: when every network fails, it is the host that is down, not the
   * networks.
   */
  settle(host: string, failed: { uplink: Uplink; error: string }[], winner?: Uplink): void {
    if (winner) {
      winner.strikes = 0
      if (winner.health !== 'up') {
        winner.health = 'up'
        winner.cooldownMs = COOLDOWN_MIN_MS
        winner.lastError = undefined
      }
      if (this.stickyHosts.some((pattern) => hostMatches(host, pattern))) {
        this.sticky.set(host.toLowerCase(), { id: winner.id, until: this.now() + STICKY_TTL_MS })
      }
    }
    if (!winner) return
    for (const { uplink, error } of failed) this.fault(uplink, error)
  }

  /** Something that is surely the network's fault: it timed out on a host another network
   * reached, or the device is gone. */
  fault(uplink: Uplink, error: string): void {
    uplink.failures++
    uplink.strikes++
    uplink.lastError = error
    if (uplink.health === 'probing' || uplink.strikes >= STRIKES_TO_DOWN) {
      const wasProbing = uplink.health === 'probing'
      uplink.health = 'down'
      uplink.retryAt = this.now() + uplink.cooldownMs
      if (wasProbing) uplink.cooldownMs = Math.min(COOLDOWN_MAX_MS, uplink.cooldownMs * 2)
      uplink.strikes = 0
    }
  }

  /** Once a second: the bytes each network moved in that second. */
  sample(bytes: Map<string, { rx: number; tx: number }>, seconds = 1): void {
    for (const uplink of this.uplinks.values()) {
      const moved = bytes.get(uplink.id) ?? { rx: 0, tx: 0 }
      uplink.rxBytes += moved.rx
      uplink.txBytes += moved.tx
      uplink.rxRate = moved.rx / seconds
      uplink.txRate = moved.tx / seconds
      uplink.capacity = Math.max(uplink.rxRate, uplink.capacity * CAPACITY_DECAY ** seconds)
    }
    const now = this.now()
    for (const [host, pin] of this.sticky) if (pin.until <= now) this.sticky.delete(host)
  }
}
