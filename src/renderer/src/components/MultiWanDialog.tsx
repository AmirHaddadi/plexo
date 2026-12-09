import type { MultiWanSettings, MultiWanState, UplinkState } from '@shared/multiWan'
import { AlertTriangle, Copy, Send, Waypoints } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useFormatSpeed } from '../hooks/useFormatSpeed'
import { describeError, formatBytes } from '../utils/format'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { Switch } from './ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

const hintClass = 'text-[12px] leading-snug text-muted-foreground'
const rowClass = 'flex items-center justify-between gap-3'

/** The Multi-WAN proxy's state, kept current from the main process. */
function useMultiWan(): MultiWanState | null {
  const [state, setState] = useState<MultiWanState | null>(null)
  useEffect(() => {
    let live = true
    void window.plexo.multiWanState().then((s) => live && setState(s))
    const off = window.plexo.onMultiWanChanged(setState)
    return () => {
      live = false
      off()
    }
  }, [])
  return state
}

/** The status bar's button for the proxy: lit while it runs, with the combined speed. */
export function MultiWanButton(): React.JSX.Element {
  const state = useMultiWan()
  const formatSpeed = useFormatSpeed()
  const [open, setOpen] = useState(false)
  const running = state?.running === true
  const up = state?.uplinks.filter((u) => u.health === 'up').length ?? 0
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label="Multi-WAN proxy"
              onClick={() => setOpen(true)}
              className={`flex h-[26px] shrink-0 cursor-default items-center gap-1.5 rounded-[6px] border-[0.5px] border-border px-2 [-webkit-app-region:no-drag] ${
                running
                  ? 'bg-[var(--color-wifi)]/15 text-foreground'
                  : 'bg-secondary text-[var(--text-secondary)] hover:text-foreground'
              }`}
            >
              <Waypoints className="size-3.5" />
              {running ? (
                <span className="tabular-nums">
                  {up}× · {formatSpeed(state?.rxRate ?? 0)}
                </span>
              ) : (
                'Proxy'
              )}
            </button>
          }
        />
        <TooltipContent>
          {state?.error
            ? state.error
            : running
              ? `Multi-WAN proxy on 127.0.0.1:${state?.settings.port}`
              : 'Multi-WAN proxy: off'}
        </TooltipContent>
      </Tooltip>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[520px]">
          {open && state && <MultiWanPanel state={state} />}
        </DialogContent>
      </Dialog>
    </>
  )
}

function MultiWanPanel({ state }: { state: MultiWanState }): React.JSX.Element {
  const formatSpeed = useFormatSpeed()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const { settings } = state
  const [port, setPort] = useState(String(settings.port))
  const [sticky, setSticky] = useState(settings.stickyHosts.join(', '))
  const [bypass, setBypass] = useState(settings.bypassHosts.join(', '))

  const save = async (patch: Partial<MultiWanSettings>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.plexo.multiWanConfigure(patch)
    } catch (e) {
      setError(describeError(e))
    } finally {
      setBusy(false)
    }
  }
  const hosts = (text: string): string[] =>
    text
      .split(/[\s,]+/)
      .map((h) => h.trim())
      .filter(Boolean)
  const address = `127.0.0.1:${settings.port}`

  return (
    <>
      <div className="border-b-[0.5px] border-border px-5 pt-4 pb-3">
        <DialogTitle className="text-[15px]">Multi-WAN proxy</DialogTitle>
        <p className={`${hintClass} mt-1`}>
          Lends every connected network to other programs: each new connection goes out of the least
          busy network, and a network that fails is skipped. Programs that open many connections
          (browsers, download managers, Telegram) get the networks&apos; speeds combined; one single
          connection runs at one network&apos;s speed.
        </p>
      </div>

      <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4 text-[13px]">
        <label className={rowClass}>
          <span className="font-medium">Proxy on</span>
          <Switch
            checked={settings.enabled}
            disabled={busy}
            onCheckedChange={(enabled) => void save({ enabled })}
          />
        </label>

        {state.error && <Warning>{state.error}</Warning>}
        {!state.bindingSupported && (
          <Warning>
            This computer can&apos;t send a connection out of a chosen network, so everything leaves
            by the default route and nothing is combined.
          </Warning>
        )}

        <div className={rowClass}>
          <span>Port</span>
          <div className="flex items-center gap-2">
            <Input
              value={port}
              inputMode="numeric"
              onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
              onBlur={() => {
                const n = Number(port)
                if (n >= 1024 && n <= 65535 && n !== settings.port) void save({ port: n })
                else setPort(String(settings.port))
              }}
              className="h-7 w-24 font-mono"
            />
            <CopyButton text={address} label="Copy address" />
          </div>
        </div>
        <p className={`${hintClass} -mt-3`}>
          HTTP and SOCKS5 on the same port. For a program with its own proxy setting, use{' '}
          <span className="font-mono">{address}</span>.
        </p>

        <label className={rowClass}>
          <span>Use for the whole system</span>
          <Switch
            checked={settings.systemProxy}
            disabled={busy || !state.systemProxy.supported}
            onCheckedChange={(systemProxy) => void save({ systemProxy })}
          />
        </label>
        <p className={`${hintClass} -mt-3`}>
          {state.systemProxy.supported
            ? 'Points the system proxy setting at Plexo while it runs (Chrome, Edge, Firefox on "system proxy", most apps). Put back when Plexo quits; if Plexo stops unexpectedly, browsers go direct.'
            : "This desktop's proxy setting can't be changed by Plexo: set programs to the address above."}
        </p>
        {state.systemProxy.error && <Warning>{state.systemProxy.error}</Warning>}

        <div className={rowClass}>
          <span>Telegram Desktop</span>
          <Button
            size="xs"
            variant="outline"
            disabled={!state.running}
            onClick={() => void window.plexo.multiWanOpenTelegram().catch(() => {})}
          >
            <Send /> Add proxy to Telegram
          </Button>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between">
            <span className="font-medium">Networks</span>
            {state.running && (
              <span className="font-mono text-[12px] text-muted-foreground tabular-nums">
                ↓ {formatSpeed(state.rxRate)} ↑ {formatSpeed(state.txRate)}
              </span>
            )}
          </div>
          {state.uplinks.length === 0 && state.excludedNetworks.length === 0 && (
            <p className={hintClass}>No network is connected.</p>
          )}
          {state.uplinks.map((uplink) => (
            <UplinkRow
              key={uplink.id}
              uplink={uplink}
              disabled={busy}
              onExclude={() => void save({ excluded: [...settings.excluded, uplink.id] })}
              onWeight={(weight) =>
                void save({ weights: { ...settings.weights, [uplink.id]: weight } })
              }
            />
          ))}
          {state.excludedNetworks.map((network) => (
            <div
              key={network.id}
              className="flex items-center justify-between rounded-md border-[0.5px] border-dashed border-border px-3 py-2 text-muted-foreground"
            >
              <span>{network.name} — left out</span>
              <Switch
                checked={false}
                disabled={busy}
                onCheckedChange={() =>
                  void save({ excluded: settings.excluded.filter((id) => id !== network.id) })
                }
              />
            </div>
          ))}
          <p className={hintClass}>
            A network with a proxy of its own (set in its network menu: a v2rayNG or v2rayN inbound,
            say) sends its share through that proxy, reached over that network.
          </p>
        </div>

        <label className="flex flex-col gap-1">
          <span>Keep on one network</span>
          <Input
            value={sticky}
            placeholder="bank.example, accounts.example.com"
            onChange={(e) => setSticky(e.target.value)}
            onBlur={() => void save({ stickyHosts: hosts(sticky) })}
            className="h-7 font-mono text-[12px]"
          />
          <span className={hintClass}>
            Sites that sign you out when your address changes: all their connections use one
            network.
          </span>
        </label>

        <label className="flex flex-col gap-1">
          <span>Go direct (system proxy only)</span>
          <Input
            value={bypass}
            placeholder="example.ir, intranet.example"
            onChange={(e) => setBypass(e.target.value)}
            onBlur={() => void save({ bypassHosts: hosts(bypass) })}
            className="h-7 font-mono text-[12px]"
          />
        </label>

        {error && <Warning>{error}</Warning>}
      </div>
    </>
  )
}

function UplinkRow({
  uplink,
  disabled,
  onExclude,
  onWeight
}: {
  uplink: UplinkState
  disabled: boolean
  onExclude: () => void
  onWeight: (weight: number) => void
}): React.JSX.Element {
  const formatSpeed = useFormatSpeed()
  const dot =
    uplink.health === 'up'
      ? 'bg-emerald-500'
      : uplink.health === 'probing'
        ? 'bg-amber-500'
        : 'bg-red-500'
  return (
    <div className="flex flex-col gap-1 rounded-md border-[0.5px] border-border px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`size-2 shrink-0 rounded-full ${dot}`} aria-label={uplink.health} />
          <span className="truncate font-medium">{uplink.name}</span>
          <span className="text-[11px] text-muted-foreground">{uplink.kind}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
            Share
            <select
              value={uplink.weight}
              disabled={disabled}
              onChange={(e) => onWeight(Number(e.target.value))}
              className="rounded border-[0.5px] border-border bg-transparent px-1 font-mono text-[11px]"
            >
              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </select>
          </label>
          <Switch checked disabled={disabled} onCheckedChange={() => onExclude()} />
        </div>
      </div>
      <div className="flex justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
        <span>
          ↓ {formatSpeed(uplink.rxRate)} · {uplink.active} open · {formatBytes(uplink.rxBytes)}
        </span>
        {uplink.failures > 0 && <span>{uplink.failures} failed</span>}
      </div>
      {uplink.via && (
        <div className="text-[11px] text-muted-foreground">
          via <span className="font-mono">{uplink.via}</span>
          {uplink.viaLoopback && (
            <span className="text-amber-600 dark:text-amber-400">
              {' '}
              — on this computer: it leaves by that program&apos;s own route, so this share
              isn&apos;t pinned to this network.
            </span>
          )}
        </div>
      )}
      {uplink.health !== 'up' && uplink.lastError && (
        <div className="text-[11px] text-red-600 dark:text-red-400">{uplink.lastError}</div>
      )}
    </div>
  )
}

function Warning({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-[12px] leading-snug text-amber-700 dark:text-amber-300">
      <AlertTriangle className="mt-px size-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  )
}

function CopyButton({ text, label }: { text: string; label: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      size="icon-xs"
      variant="outline"
      aria-label={label}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1200)
        })
      }
    >
      {copied ? '✓' : <Copy />}
    </Button>
  )
}
