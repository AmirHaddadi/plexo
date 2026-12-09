import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, connect } from 'node:net'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { outboundsFor, type Profile } from './profiles'

const run = promisify(execFile)
const EXE = process.platform === 'win32' ? 'xray.exe' : 'xray'

/**
 * Plexo doesn't speak the v2ray protocols itself: it runs Xray-core, the one the user already
 * has (v2rayN's, or any on the PATH), with a config of its own. Each network that has a profile
 * gets a SOCKS inbound on 127.0.0.1, routed to that profile's outbound, and that outbound is
 * bound to the network's device (sockopt.interface, plus sendThrough its address): each
 * network's tunnel leaves by that network, whatever the computer's default route is.
 */

/** The places Xray usually is: chosen by hand, inside v2rayN, or on the PATH. */
export function xrayCandidates(chosen: string, v2rayNDir: string | null): string[] {
  if (chosen) return [chosen]
  const found: string[] = []
  if (v2rayNDir) found.push(join(v2rayNDir, 'bin', 'xray', EXE), join(v2rayNDir, 'bin', EXE))
  for (const dir of (process.env.PATH ?? '').split(delimiter)) if (dir) found.push(join(dir, EXE))
  if (process.platform !== 'win32') {
    found.push('/usr/local/bin/xray', '/usr/bin/xray', '/opt/homebrew/bin/xray')
  }
  return [...new Set(found)]
}

export interface XrayBinary {
  path: string
  version: string
}

/** The first candidate that runs and says it is Xray. */
export async function findXray(candidates: string[]): Promise<XrayBinary | null> {
  for (const path of candidates) {
    if (!existsSync(path)) continue
    try {
      const { stdout } = await run(path, ['version'], { timeout: 5_000, windowsHide: true })
      const version = /^Xray\s+(\S+)/m.exec(stdout)?.[1]
      if (version) return { path, version }
    } catch {
      // Not runnable here: the next one.
    }
  }
  return null
}

/** A port nothing is listening on, on 127.0.0.1. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

export interface Tunnel {
  /** A NetworkInterfaceInfo id. */
  networkId: string
  device: string
  localAddress?: string
  /** What it was chosen by, to tell when it changed. */
  profileKey: string
  profile: Profile
}

export type XrayStatus = 'off' | 'starting' | 'running' | 'error'

/** One Xray process carrying every network's tunnel, restarted when the tunnels change. */
export class XrayRunner {
  private child: ChildProcess | null = null
  private signature = ''
  private ports = new Map<string, number>()
  private log: string[] = []
  private restarts = 0
  private restartTimer: NodeJS.Timeout | undefined
  private stopping = false
  private leftoverChecked = false
  status: XrayStatus = 'off'
  error: string | undefined

  constructor(
    private readonly workDir: string,
    private readonly onChange: () => void
  ) {}

  /** The SOCKS port carrying `networkId`'s tunnel, while Xray runs. */
  portFor(networkId: string): number | undefined {
    return this.status === 'running' ? this.ports.get(networkId) : undefined
  }

  /** Runs Xray for exactly these tunnels (none: stops it). A no-op when nothing changed. */
  async apply(binary: XrayBinary | null, tunnels: Tunnel[]): Promise<void> {
    const signature = JSON.stringify([
      binary?.path,
      tunnels.map((t) => [t.networkId, t.device, t.localAddress, t.profileKey, t.profile])
    ])
    if (signature === this.signature && (this.child || tunnels.length === 0)) return
    this.signature = signature
    await this.stop()
    this.error = undefined
    if (tunnels.length === 0) return
    if (!binary) {
      this.status = 'error'
      this.error = 'Xray was not found. Install v2rayN or Xray, or choose the xray file.'
      return
    }
    this.restarts = 0
    await this.start(binary, tunnels)
  }

  async stop(): Promise<void> {
    clearTimeout(this.restartTimer)
    const child = this.child
    this.child = null
    this.status = 'off'
    this.ports.clear()
    if (!child || child.exitCode !== null) return
    this.stopping = true
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve()
      }, 3_000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      child.kill()
    })
    this.stopping = false
  }

  /** An Xray a crashed Plexo left running holds its tunnels open for nothing: stopped, but only
   * when it is surely ours (Linux, where its command line can be checked). */
  private async stopLeftover(): Promise<void> {
    if (this.leftoverChecked) return
    this.leftoverChecked = true
    const pidFile = join(this.workDir, 'xray.pid')
    try {
      const pid = Number(await readFile(pidFile, 'utf8'))
      if (process.platform === 'linux' && Number.isInteger(pid) && pid > 1) {
        const cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8')
        if (cmdline.includes(join(this.workDir, 'config.json'))) process.kill(pid)
      }
    } catch {
      // No leftover.
    }
    await rm(pidFile, { force: true })
  }

  private async start(binary: XrayBinary, tunnels: Tunnel[]): Promise<void> {
    this.status = 'starting'
    this.onChange()
    await this.stopLeftover()
    const inbounds: unknown[] = []
    const outbounds: unknown[] = []
    const rules: unknown[] = []
    const ports = new Map<string, number>()
    const problems: string[] = []
    for (const [i, tunnel] of tunnels.entries()) {
      const suffix = `@net${i}`
      let carried: Record<string, unknown>[]
      try {
        carried = outboundsFor(tunnel.profile, suffix, tunnel.device, tunnel.localAddress)
      } catch (error) {
        problems.push(`${tunnel.profile.name}: ${(error as Error).message}`)
        continue
      }
      const port = await freePort()
      ports.set(tunnel.networkId, port)
      inbounds.push({
        tag: `in${suffix}`,
        listen: '127.0.0.1',
        port,
        protocol: 'socks',
        settings: { auth: 'noauth', udp: false }
      })
      outbounds.push(...carried)
      rules.push({ type: 'field', inboundTag: [`in${suffix}`], outboundTag: carried[0].tag })
    }
    if (ports.size === 0) {
      this.status = 'error'
      this.error = problems.join('; ')
      return
    }

    const config = {
      log: { loglevel: 'warning' },
      inbounds,
      outbounds,
      routing: { domainStrategy: 'AsIs', rules }
    }
    await mkdir(this.workDir, { recursive: true })
    const file = join(this.workDir, 'config.json')
    // The profiles' passwords are in it: readable by this user only.
    await writeFile(file, JSON.stringify(config, null, 2), { mode: 0o600 })
    await chmod(file, 0o600).catch(() => {})

    this.log = []
    const child = spawn(binary.path, ['run', '-c', file], {
      cwd: dirname(binary.path),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    this.child = child
    if (child.pid) void writeFile(join(this.workDir, 'xray.pid'), String(child.pid)).catch(() => {})
    const note = (chunk: Buffer): void => {
      this.log.push(...chunk.toString('utf8').split('\n').filter(Boolean))
      if (this.log.length > 50) this.log.splice(0, this.log.length - 50)
    }
    child.stdout?.on('data', note)
    child.stderr?.on('data', note)
    child.once('error', (error) => {
      this.error = error.message
    })
    child.once('exit', (code) => {
      if (this.child !== child || this.stopping) return
      this.child = null
      this.status = 'error'
      this.error = this.lastProblem() ?? `Xray stopped (exit ${String(code)})`
      this.onChange()
      // Back after a pause, unless it keeps falling over: a config Xray refuses won't fix itself.
      if (this.restarts++ < 5) {
        this.restartTimer = setTimeout(
          () => void this.start(binary, tunnels),
          Math.min(30_000, 1_000 * 2 ** this.restarts)
        )
      }
    })

    // Ready once every inbound answers.
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && this.child === child) {
      const ready = await Promise.all([...ports.values()].map(listening))
      if (ready.every(Boolean)) {
        this.ports = ports
        this.status = 'running'
        this.error = problems.length ? problems.join('; ') : undefined
        this.onChange()
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    if (this.child === child) {
      this.error = this.lastProblem() ?? 'Xray did not start in time'
      await this.stop()
      this.status = 'error'
    }
    this.onChange()
  }

  private lastProblem(): string | undefined {
    return [...this.log].reverse().find((line) => /fail|error|invalid/i.test(line))
  }
}
