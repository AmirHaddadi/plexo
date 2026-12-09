import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { readJson, updateJson } from '../jsonFile'

const run = promisify(execFile)
const TIMEOUT_MS = 5_000

/**
 * Points the operating system's proxy setting at Plexo's PAC file, and puts back what was there.
 *
 * A PAC file rather than a fixed proxy, for when Plexo isn't running: the PAC says
 * "PROXY 127.0.0.1:port; DIRECT", and a browser that can't fetch the PAC or reach the proxy goes
 * direct. So a crash, a kill or a power cut leaves the internet working, not pointed at a dead
 * port. The setting is still put back at the next launch from the backup written before it was
 * changed (see restoreLeftover).
 *
 * Windows: the user's WinINET settings (Chrome, Edge, Telegram, most apps), applied at once.
 * macOS: every enabled network service's auto-proxy URL (networksetup).
 * Linux: GNOME's proxy settings (gsettings), which Chrome, Firefox and GNOME apps follow.
 */

interface WindowsBackup {
  os: 'win32'
  autoConfigUrl: string | null
  proxyEnable: number | null
}
interface MacBackup {
  os: 'darwin'
  services: { name: string; url: string; enabled: boolean }[]
}
interface GnomeBackup {
  os: 'linux'
  mode: string
  autoconfigUrl: string
}
type Backup = WindowsBackup | MacBackup | GnomeBackup

const INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

export class SystemProxy {
  private applied = false

  constructor(private readonly backupPath: string) {}

  get isApplied(): boolean {
    return this.applied
  }

  /** Whether this computer has a proxy setting Plexo knows how to change. */
  async supported(): Promise<boolean> {
    if (process.platform === 'win32' || process.platform === 'darwin') return true
    if (process.platform !== 'linux') return false
    try {
      await run('gsettings', ['get', 'org.gnome.system.proxy', 'mode'], { timeout: TIMEOUT_MS })
      return true
    } catch {
      return false
    }
  }

  /** Points the system at `pacUrl`. The settings it replaces are saved first, once: applying
   * again (a new port) keeps the original backup. */
  async apply(pacUrl: string): Promise<void> {
    const existing = (await readJson(this.backupPath)) as Backup | undefined
    if (!existing) {
      const backup = await this.read()
      await updateJson(this.backupPath, () => backup)
    }
    await this.write(pacUrl)
    this.applied = true
  }

  /** Puts back what was there before apply. Does nothing when there's no backup. */
  async restore(): Promise<void> {
    const backup = (await readJson(this.backupPath)) as Backup | undefined
    this.applied = false
    if (!backup) return
    if (backup.os === process.platform) await this.writeBack(backup)
    await rm(this.backupPath, { force: true })
  }

  /** A backup still on disk means the last run didn't get to put the setting back: put it back
   * now, before anything else decides whether to apply it again. */
  async restoreLeftover(): Promise<boolean> {
    if ((await readJson(this.backupPath)) === undefined) return false
    await this.restore()
    return true
  }

  private async read(): Promise<Backup> {
    if (process.platform === 'win32') {
      return {
        os: 'win32',
        autoConfigUrl: await regQuery('AutoConfigURL'),
        proxyEnable: Number(await regQuery('ProxyEnable')) || 0 // reg prints 0x1
      }
    }
    if (process.platform === 'darwin') {
      const services: MacBackup['services'] = []
      for (const name of await macServices()) {
        const { stdout } = await run('networksetup', ['-getautoproxyurl', name], {
          timeout: TIMEOUT_MS
        })
        const url = /^URL:\s*(.*)$/m.exec(stdout)?.[1]?.trim() ?? ''
        const enabled = /^Enabled:\s*Yes/im.test(stdout)
        services.push({ name, url: url === '(null)' ? '' : url, enabled })
      }
      return { os: 'darwin', services }
    }
    return {
      os: 'linux',
      mode: await gsettingsGet('mode'),
      autoconfigUrl: await gsettingsGet('autoconfig-url')
    }
  }

  private async write(pacUrl: string): Promise<void> {
    if (process.platform === 'win32') {
      await regSet('AutoConfigURL', 'REG_SZ', pacUrl)
      // A fixed proxy left on (v2rayN's "system proxy", say) is turned off while the PAC is
      // in place, and back on with the rest.
      await regSet('ProxyEnable', 'REG_DWORD', '0')
      await notifyWindows()
    } else if (process.platform === 'darwin') {
      for (const name of await macServices()) {
        await run('networksetup', ['-setautoproxyurl', name, pacUrl], { timeout: TIMEOUT_MS })
        await run('networksetup', ['-setautoproxystate', name, 'on'], { timeout: TIMEOUT_MS })
      }
    } else {
      await gsettingsSet('autoconfig-url', pacUrl)
      await gsettingsSet('mode', 'auto')
    }
  }

  private async writeBack(backup: Backup): Promise<void> {
    if (backup.os === 'win32') {
      if (backup.autoConfigUrl) await regSet('AutoConfigURL', 'REG_SZ', backup.autoConfigUrl)
      else await regDelete('AutoConfigURL')
      await regSet('ProxyEnable', 'REG_DWORD', String(backup.proxyEnable ?? 0))
      await notifyWindows()
    } else if (backup.os === 'darwin') {
      for (const { name, url, enabled } of backup.services) {
        try {
          if (url) {
            await run('networksetup', ['-setautoproxyurl', name, url], { timeout: TIMEOUT_MS })
          }
          await run('networksetup', ['-setautoproxystate', name, enabled ? 'on' : 'off'], {
            timeout: TIMEOUT_MS
          })
        } catch (error) {
          // A service removed since: nothing to put back on it.
          console.warn('[plexo] restoring proxy on', name, error)
        }
      }
    } else {
      await gsettingsSet('autoconfig-url', backup.autoconfigUrl)
      await gsettingsSet('mode', backup.mode)
    }
  }
}

// ── Windows ──

async function regQuery(name: string): Promise<string | null> {
  try {
    const { stdout } = await run('reg', ['query', INTERNET_SETTINGS, '/v', name], {
      timeout: TIMEOUT_MS,
      windowsHide: true
    })
    const match = new RegExp(`${name}\\s+REG_\\w+\\s+(.*)$`, 'm').exec(stdout)
    return match ? match[1].trim() : null
  } catch {
    return null // Not set.
  }
}

async function regSet(name: string, type: string, value: string): Promise<void> {
  await run('reg', ['add', INTERNET_SETTINGS, '/v', name, '/t', type, '/d', value, '/f'], {
    timeout: TIMEOUT_MS,
    windowsHide: true
  })
}

async function regDelete(name: string): Promise<void> {
  try {
    await run('reg', ['delete', INTERNET_SETTINGS, '/v', name, '/f'], {
      timeout: TIMEOUT_MS,
      windowsHide: true
    })
  } catch {
    // Already gone.
  }
}

/** Tells running programs the settings changed, as the Settings app does; without it they
 * only notice at their next start. */
async function notifyWindows(): Promise<void> {
  try {
    const koffi: typeof import('koffi') = createRequire(__filename)('koffi')
    const wininet = koffi.load('wininet.dll')
    const setOption = wininet.func(
      'int __stdcall InternetSetOptionW(void *, uint32_t, void *, uint32_t)'
    )
    const INTERNET_OPTION_SETTINGS_CHANGED = 39
    const INTERNET_OPTION_REFRESH = 37
    setOption(null, INTERNET_OPTION_SETTINGS_CHANGED, null, 0)
    setOption(null, INTERNET_OPTION_REFRESH, null, 0)
  } catch (error) {
    console.warn('[plexo] could not announce the proxy change', error)
  }
}

// ── macOS ──

async function macServices(): Promise<string[]> {
  const { stdout } = await run('networksetup', ['-listallnetworkservices'], {
    timeout: TIMEOUT_MS
  })
  // The first line explains the asterisk; an asterisk marks a disabled service.
  return stdout
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('*'))
}

// ── Linux (GNOME) ──

async function gsettingsGet(key: string): Promise<string> {
  const { stdout } = await run('gsettings', ['get', 'org.gnome.system.proxy', key], {
    timeout: TIMEOUT_MS
  })
  // GVariant strings print quoted: 'none'.
  return stdout.trim().replace(/^'(.*)'$/, '$1')
}

async function gsettingsSet(key: string, value: string): Promise<void> {
  await run('gsettings', ['set', 'org.gnome.system.proxy', key, value], { timeout: TIMEOUT_MS })
}
