import { createServer, isIP, type Server, type Socket } from 'node:net'
import type { Scheduler, Uplink } from './uplinks'

/** How the proxy reaches the outside: kept apart from the server so it can be tested without
 * real networks (the service wires it to network/routes.ts). */
export interface ProxyDialer {
  /** A TCP connection to host:port leaving through network `uplinkId` (and its upstream proxy,
   * when it has one). */
  dial(uplinkId: string, host: string, port: number, signal: AbortSignal): Promise<Socket>
  /** A TCP connection by the computer's own routes: for local addresses, which no single
   * network can be forced to reach. */
  direct(host: string, port: number, signal: AbortSignal): Promise<Socket>
}

export interface ProxyOptions {
  scheduler: Scheduler
  dialer: ProxyDialer
  /** The PAC file served at /proxy.pac. */
  pac: () => string
  /** What GET /status answers, as JSON. */
  status: () => unknown
  /** How long one network gets to connect before the connection is tried on another. */
  attemptTimeoutMs?: number
  /** How long the first network is waited on before the next is started alongside it. */
  staggerMs?: number
}

const MAX_HEAD_BYTES = 64 * 1024
const HANDSHAKE_TIMEOUT_MS = 30_000
const DEFAULT_ATTEMPT_TIMEOUT_MS = 10_000
const DEFAULT_STAGGER_MS = 1_500

class ConnectFailure extends Error {
  constructor(
    message: string,
    /** For SOCKS5 replies: 0x04 host unreachable, 0x05 refused, 0x01 anything else. */
    readonly socksCode: number
  ) {
    super(message)
  }
}

/** Reads a client's handshake off its socket a piece at a time, then hands the socket back,
 * paused, with whatever came after the handshake. */
class HandshakeReader {
  private buffer: Buffer = Buffer.alloc(0)
  private ended = false
  private wake: (() => void) | null = null

  private readonly onData = (chunk: Buffer): void => {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    this.wake?.()
  }
  private readonly onEnd = (): void => {
    this.ended = true
    this.wake?.()
  }

  constructor(private readonly socket: Socket) {
    socket.on('data', this.onData)
    socket.on('end', this.onEnd)
    socket.on('close', this.onEnd)
  }

  private async more(): Promise<void> {
    if (this.ended) throw new Error('Client closed the connection')
    await new Promise<void>((resolve) => (this.wake = resolve))
    this.wake = null
  }

  async read(length: number): Promise<Buffer> {
    while (this.buffer.length < length) await this.more()
    const out = this.buffer.subarray(0, length)
    this.buffer = this.buffer.subarray(length)
    return out
  }

  async peek(): Promise<number> {
    while (this.buffer.length < 1) await this.more()
    return this.buffer[0]
  }

  /** Up to and including `delimiter`. */
  async readUntil(delimiter: string, max: number): Promise<Buffer> {
    for (;;) {
      const at = this.buffer.indexOf(delimiter)
      if (at !== -1) return this.read(at + delimiter.length)
      if (this.buffer.length > max) throw new Error('Request headers too large')
      await this.more()
    }
  }

  /** Stops reading; what is left over is returned, and the socket stays paused until piped. */
  release(): Buffer {
    this.socket.pause()
    this.socket.off('data', this.onData)
    this.socket.off('end', this.onEnd)
    this.socket.off('close', this.onEnd)
    const rest = this.buffer
    this.buffer = Buffer.alloc(0)
    return rest
  }
}

const IPV4_LOCAL = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./]

/** An address only this computer's own routes reach: loopback, the LAN, link-local. */
export function isLocalDestination(host: string): boolean {
  const h = host.toLowerCase()
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true
  const family = isIP(h)
  if (family === 4) return IPV4_LOCAL.some((re) => re.test(h))
  if (family === 6) return h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h)
  return false
}

/** host:port from a CONNECT target or a Host header, IPv6 brackets removed. */
export function splitHostPort(value: string, defaultPort: number): [string, number] | null {
  const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(value) ?? /^([^:]+)(?::(\d+))?$/.exec(value)
  if (!match) return null
  const port = match[2] ? Number(match[2]) : defaultPort
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !match[1]) return null
  return [match[1], port]
}

/** Both ways until either side closes; then both are closed. */
function join(client: Socket, upstream: Socket): void {
  const close = (): void => {
    client.destroy()
    upstream.destroy()
  }
  client.once('error', close)
  upstream.once('error', close)
  client.once('close', close)
  upstream.once('close', close)
  client.pipe(upstream)
  upstream.pipe(client)
}

/** Per network, the sockets carrying its traffic, for the once-a-second byte count. */
interface Tracked {
  uplinkId: string
  read: number
  written: number
}

/**
 * The local proxy: HTTP (CONNECT and plain requests), SOCKS5 and the PAC file, all on one port
 * of 127.0.0.1, told apart by the first byte a client sends. Each new connection goes out of
 * the network the scheduler picks; if that network can't connect, the next one is tried, so a
 * line that drops costs a connection a moment, not an error.
 *
 * What it can't do without a server on the other side: split one TCP connection across two
 * networks. A program that opens many connections (a browser, a download manager, Telegram's
 * parallel file parts) gets the networks combined; a single connection runs at one network's
 * speed, and dies with its network.
 */
export class MultiWanProxy {
  private server: Server | null = null
  private readonly clients = new Set<Socket>()
  private readonly tracked = new Map<Socket, Tracked>()
  /** Bytes from sockets that closed since the last sample. */
  private settled = new Map<string, { rx: number; tx: number }>()
  private port = 0

  constructor(private readonly options: ProxyOptions) {}

  get listeningPort(): number {
    return this.port
  }

  listen(port: number, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((client) => this.accept(client))
      server.once('error', reject)
      server.listen(port, host, () => {
        server.off('error', reject)
        server.on('error', (error) => console.error('[plexo] multi-wan proxy', error))
        this.server = server
        const address = server.address()
        this.port = typeof address === 'object' && address ? address.port : port
        resolve()
      })
    })
  }

  /** Stops listening and drops every connection through it. */
  close(): Promise<void> {
    const server = this.server
    this.server = null
    for (const client of this.clients) client.destroy()
    for (const socket of this.tracked.keys()) socket.destroy()
    if (!server) return Promise.resolve()
    return new Promise((resolve) => server.close(() => resolve()))
  }

  /** Bytes each network moved since the last call. */
  takeBytes(): Map<string, { rx: number; tx: number }> {
    const out = this.settled
    this.settled = new Map()
    for (const [socket, entry] of this.tracked) this.count(out, socket, entry)
    return out
  }

  private count(
    out: Map<string, { rx: number; tx: number }>,
    socket: Socket,
    entry: Tracked
  ): void {
    const read = socket.bytesRead
    const written = socket.bytesWritten
    const sum = out.get(entry.uplinkId) ?? { rx: 0, tx: 0 }
    sum.rx += Math.max(0, read - entry.read)
    sum.tx += Math.max(0, written - entry.written)
    out.set(entry.uplinkId, sum)
    entry.read = read
    entry.written = written
  }

  private accept(client: Socket): void {
    this.clients.add(client)
    client.once('close', () => this.clients.delete(client))
    client.on('error', () => client.destroy())
    client.setNoDelay(true)
    client.setTimeout(HANDSHAKE_TIMEOUT_MS, () => client.destroy())
    const reader = new HandshakeReader(client)
    void (async () => {
      const first = await reader.peek()
      if (first === 0x05) await this.socks5(client, reader)
      else await this.http(client, reader)
    })().catch(() => client.destroy())
  }

  // ── SOCKS5 (RFC 1928): CONNECT only; UDP ASSOCIATE and BIND are refused. ──

  private async socks5(client: Socket, reader: HandshakeReader): Promise<void> {
    const [, methodCount] = await reader.read(2)
    const methods = await reader.read(methodCount)
    // On 127.0.0.1 there's nothing to sign in to; a client set up with a username and password
    // anyway (some ask for one) is let through with any.
    if (methods.includes(0x00)) client.write(Buffer.from([0x05, 0x00]))
    else if (methods.includes(0x02)) {
      client.write(Buffer.from([0x05, 0x02]))
      const [, userLength] = await reader.read(2)
      await reader.read(userLength)
      const [passwordLength] = await reader.read(1)
      await reader.read(passwordLength)
      client.write(Buffer.from([0x01, 0x00]))
    } else {
      client.end(Buffer.from([0x05, 0xff]))
      return
    }

    const [, command, , addressType] = await reader.read(4)
    let host: string
    if (addressType === 0x01) host = [...(await reader.read(4))].join('.')
    else if (addressType === 0x03) {
      const [length] = await reader.read(1)
      host = (await reader.read(length)).toString('utf8')
    } else if (addressType === 0x04) {
      const raw = await reader.read(16)
      host = Array.from({ length: 8 }, (_, i) => raw.readUInt16BE(i * 2).toString(16)).join(':')
    } else {
      client.end(socksReply(0x08))
      return
    }
    const port = (await reader.read(2)).readUInt16BE(0)
    if (command !== 0x01) {
      client.end(socksReply(0x07))
      return
    }

    let upstream: Socket
    try {
      upstream = await this.open(host, port, client)
    } catch (error) {
      client.end(socksReply(error instanceof ConnectFailure ? error.socksCode : 0x01))
      return
    }
    client.write(socksReply(0x00))
    this.pipe(client, reader, upstream)
  }

  // ── HTTP: CONNECT tunnels, plain requests in absolute form, and our own few pages. ──

  private async http(client: Socket, reader: HandshakeReader): Promise<void> {
    const head = (await reader.readUntil('\r\n\r\n', MAX_HEAD_BYTES)).toString('latin1')
    const [requestLine, ...headerLines] = head.slice(0, -4).split('\r\n')
    const [method, target, version] = requestLine.split(' ')
    if (!method || !target || !/^HTTP\/1\.[01]$/.test(version ?? '')) {
      return httpError(client, 400, 'Bad request')
    }

    if (method === 'CONNECT') {
      const destination = splitHostPort(target, 443)
      if (!destination) return httpError(client, 400, 'Bad CONNECT target')
      let upstream: Socket
      try {
        upstream = await this.open(destination[0], destination[1], client)
      } catch (error) {
        return httpError(client, 502, (error as Error).message)
      }
      client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: Plexo\r\n\r\n')
      return this.pipe(client, reader, upstream)
    }

    if (target.startsWith('/')) return this.page(client, method, target, headerLines)

    let url: URL
    try {
      url = new URL(target)
    } catch {
      return httpError(client, 400, 'Bad request target')
    }
    if (url.protocol !== 'http:') return httpError(client, 400, 'Only http:// goes in plain')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = Number(url.port || 80)
    let upstream: Socket
    try {
      upstream = await this.open(host, port, client)
    } catch (error) {
      return httpError(client, 502, (error as Error).message)
    }
    // One request a connection: the client's next may be for another host, which this
    // connection doesn't go to. Connection: close has the server end it after this one.
    const hopByHop =
      /^(proxy-connection|proxy-authorization|connection|keep-alive|te|trailer|upgrade):/i
    const headers = headerLines.filter((line) => !hopByHop.test(line))
    const rewritten =
      `${method} ${url.pathname}${url.search} ${version}\r\n` +
      [...headers, 'Connection: close'].join('\r\n') +
      '\r\n\r\n'
    upstream.write(Buffer.from(rewritten, 'latin1'))
    this.pipe(client, reader, upstream)
  }

  private page(client: Socket, method: string, target: string, headerLines: string[]): void {
    const host = headerLines
      .find((line) => /^host:/i.test(line))
      ?.slice(5)
      .trim()
      .toLowerCase()
    // Host blocks DNS rebinding: a page whose name resolves to 127.0.0.1 still sends that name.
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
      return httpError(client, 403, 'Forbidden')
    }
    if (method !== 'GET') return httpError(client, 405, 'Method not allowed')
    const path = target.split('?')[0]
    if (path === '/proxy.pac') {
      return respond(client, 200, 'application/x-ns-proxy-autoconfig', this.options.pac())
    }
    if (path === '/status') {
      return respond(client, 200, 'application/json', JSON.stringify(this.options.status()))
    }
    httpError(client, 404, 'Not found')
  }

  private pipe(client: Socket, reader: HandshakeReader, upstream: Socket): void {
    client.setTimeout(0)
    client.setKeepAlive(true, 30_000)
    upstream.setKeepAlive(true, 30_000)
    upstream.setNoDelay(true)
    const rest = reader.release()
    if (rest.length) upstream.write(rest)
    join(client, upstream)
  }

  /**
   * A connection to host:port for `client`. The networks are tried best first; one that hasn't
   * connected within the stagger has the next started alongside it, and the first to connect
   * is kept. The connection is counted on its network until it closes.
   */
  private async open(host: string, port: number, client: Socket): Promise<Socket> {
    const lifetime = new AbortController()
    const onGone = (): void => lifetime.abort()
    client.once('close', onGone)
    try {
      if (isLocalDestination(host)) {
        if (port === this.port && /^(127\.|localhost$|::1$)/.test(host)) {
          throw new ConnectFailure('That is this proxy', 0x02)
        }
        return await withTimeout(
          (signal) => this.options.dialer.direct(host, port, signal),
          this.options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS,
          lifetime.signal
        )
      }
      return await this.race(host, port, lifetime.signal)
    } finally {
      client.off('close', onGone)
    }
  }

  private race(host: string, port: number, signal: AbortSignal): Promise<Socket> {
    const { scheduler, dialer } = this.options
    const order = scheduler.order(host)
    if (order.length === 0) {
      return Promise.reject(new ConnectFailure('No network is connected', 0x03))
    }
    const timeoutMs = this.options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS
    const staggerMs = this.options.staggerMs ?? DEFAULT_STAGGER_MS

    return new Promise((resolve, reject) => {
      const attempts = new Map<Uplink, AbortController>()
      const failed: { uplink: Uplink; error: string }[] = []
      let next = 0
      let done = false
      let stagger: NodeJS.Timeout | undefined

      const finish = (winner?: { uplink: Uplink; socket: Socket }): void => {
        if (done) return
        done = true
        clearTimeout(stagger)
        signal.removeEventListener('abort', onAbort)
        for (const [uplink, controller] of attempts) {
          if (uplink !== winner?.uplink) controller.abort()
        }
        if (winner) {
          scheduler.settle(host, failed, winner.uplink)
          this.track(winner.uplink, winner.socket)
          resolve(winner.socket)
        } else if (!signal.aborted) {
          scheduler.settle(host, failed)
          const last = failed.at(-1)?.error ?? 'Could not connect'
          reject(new ConnectFailure(`${host}:${port} — ${last}`, socksCodeFor(last)))
        } else {
          reject(new Error('Client went away'))
        }
      }
      const onAbort = (): void => finish()

      const launch = (): void => {
        clearTimeout(stagger)
        if (done || next >= order.length) return
        const uplink = order[next++]
        const controller = new AbortController()
        attempts.set(uplink, controller)
        scheduler.opened(uplink)
        void withTimeout(
          (attemptSignal) => dialer.dial(uplink.id, host, port, attemptSignal),
          timeoutMs,
          AbortSignal.any([signal, controller.signal])
        ).then(
          (socket) => {
            if (done) {
              socket.destroy()
              scheduler.closed(uplink)
              return
            }
            finish({ uplink, socket })
          },
          (error: Error) => {
            scheduler.closed(uplink)
            attempts.delete(uplink)
            if (done) return
            failed.push({ uplink, error: error.message })
            if (next < order.length) launch()
            else if (attempts.size === 0) finish()
          }
        )
        if (next < order.length) stagger = setTimeout(launch, staggerMs)
      }

      if (signal.aborted) return reject(new Error('Client went away'))
      signal.addEventListener('abort', onAbort, { once: true })
      launch()
    })
  }

  private track(uplink: Uplink, socket: Socket): void {
    const entry: Tracked = { uplinkId: uplink.id, read: 0, written: 0 }
    this.tracked.set(socket, entry)
    socket.once('close', () => {
      this.count(this.settled, socket, entry)
      this.tracked.delete(socket)
      this.options.scheduler.closed(uplink)
    })
  }
}

function socksCodeFor(message: string): number {
  if (/refused/i.test(message)) return 0x05
  if (/ENOTFOUND|EAI_AGAIN|resolve|unreachable|EHOSTUNREACH|ENETUNREACH/i.test(message)) return 0x04
  return 0x01
}

function socksReply(code: number): Buffer {
  return Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
}

function respond(client: Socket, status: number, type: string, body: string): void {
  const payload = Buffer.from(body, 'utf8')
  client.end(
    Buffer.concat([
      Buffer.from(
        `HTTP/1.1 ${status} ${status === 200 ? 'OK' : 'Error'}\r\nContent-Type: ${type}\r\n` +
          `Content-Length: ${payload.length}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n`
      ),
      payload
    ])
  )
}

function httpError(client: Socket, status: number, message: string): void {
  respond(client, status, 'text/plain; charset=utf-8', `Plexo: ${message}\n`)
}

/** `open` given `timeoutMs`, given up on when `signal` is. */
async function withTimeout(
  open: (signal: AbortSignal) => Promise<Socket>,
  timeoutMs: number,
  signal: AbortSignal
): Promise<Socket> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('Timed out connecting')), timeoutMs)
  const combined = AbortSignal.any([signal, controller.signal])
  try {
    return await new Promise<Socket>((resolve, reject) => {
      const onAbort = (): void =>
        reject(controller.signal.aborted ? new Error('Timed out connecting') : new Error('Aborted'))
      if (combined.aborted) return onAbort()
      combined.addEventListener('abort', onAbort, { once: true })
      open(combined).then(
        (socket) => {
          combined.removeEventListener('abort', onAbort)
          // Connected just as it was given up on: not wanted any more.
          if (combined.aborted) {
            socket.destroy()
            return onAbort()
          }
          resolve(socket)
        },
        (error) => {
          combined.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  } finally {
    clearTimeout(timer)
  }
}
