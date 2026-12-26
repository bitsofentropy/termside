import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Cable,
  Check,
  Cpu,
  HardDrive,
  Keyboard,
  MemoryStick,
  OctagonAlert,
  Timer,
  TriangleAlert,
  X,
} from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { isDesktop, type Profile } from '../../../shared/types'
import { openForwards, targetOf, terminals } from '../lib/actions'
import { call } from '../lib/api'
import { formatBytes, formatUptime } from '../lib/format'
import { useT } from '../lib/i18n'
import { useStore } from '../lib/store'

const rate = (bytes: number) => `${formatBytes(bytes)}/s`
const level = (percent: number) => (percent >= 90 ? 'critical' : percent >= 75 ? 'warning' : 'normal')

/** A small area chart with a fixed scale from 0 to 100 %. */
function Sparkline({ values, label }: { values: number[]; label: string }) {
  const width = 72
  const height = 18
  const step = width / 59
  const start = width - (values.length - 1) * step
  const points = values.map(
    (v, i) => `${(start + i * step).toFixed(1)},${(height - 1 - (v / 100) * (height - 2)).toFixed(1)}`,
  )
  return (
    <svg className="sparkline" width={width} height={height} role="img" aria-label={label}>
      {values.length > 1 && (
        <>
          <polygon points={`${start.toFixed(1)},${height} ${points.join(' ')} ${width},${height}`} />
          <polyline points={points.join(' ')} />
        </>
      )}
    </svg>
  )
}

function Meter(props: {
  icon: ReactNode
  label: string
  percent?: number
  value: string
  tooltip: string
  children?: ReactNode
}) {
  const state = level(props.percent ?? 0)
  return (
    <div className={`meter ${state}`} title={props.tooltip}>
      {/* The warning is an icon as well, so that it does not depend on color alone. */}
      {state === 'critical' ? (
        <OctagonAlert size={13} />
      ) : state === 'warning' ? (
        <TriangleAlert size={13} />
      ) : (
        props.icon
      )}
      <span className="meter-label">{props.label}</span>
      {props.children}
      <span className="meter-value">{props.value}</span>
    </div>
  )
}

const Bar = ({ percent }: { percent: number }) => (
  <span className="bar">
    <span style={{ width: `${percent}%` }} />
  </span>
)

function Transfers() {
  const t = useT()
  const transfers = useStore((s) => s.transfers)
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const running = transfers.filter((x) => x.state === 'running')
  const total = running.reduce((sum, x) => sum + x.total, 0)
  const bytes = running.reduce((sum, x) => sum + x.bytes, 0)

  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [open])

  return (
    <div className="transfers" ref={box}>
      <button type="button" className="status-button" title={t('transfers')} onClick={() => setOpen(!open)}>
        <ArrowDownUp size={13} />
        {running.length > 0 && `${total ? Math.floor((bytes / total) * 100) : 0} %`}
      </button>
      {open && (
        <div className="popover">
          <h3>{t('transfers')}</h3>
          {transfers.length === 0 && <p className="muted">{t('noTransfers')}</p>}
          {transfers.map((x) => (
            <div key={x.id} className="transfer">
              <span className="transfer-name">
                {x.direction === 'upload' ? '↑' : '↓'} {x.label}
              </span>
              {x.state === 'running' ? (
                <button
                  type="button"
                  className="icon-button small"
                  title={t('cancel')}
                  onClick={() => call('transfer:cancel', x.id)}
                >
                  <X size={12} />
                </button>
              ) : (
                x.state === 'done' && <Check size={13} className="good" aria-label={t('done')} />
              )}
              {x.state === 'running' && <Bar percent={x.total ? (x.bytes / x.total) * 100 : 0} />}
              <small className={x.state === 'failed' ? 'error-text' : ''}>
                {x.state === 'failed'
                  ? `${t('failed')}: ${x.error}`
                  : x.state === 'cancelled'
                    ? t('cancelled')
                    : x.state === 'done'
                      ? formatBytes(x.total)
                      : `${formatBytes(x.bytes)} / ${formatBytes(x.total)}`}
              </small>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function Forwards({ profile }: { profile: Profile }) {
  const t = useT()
  const forwards = useStore((s) => s.forwards[profile.id])
  const active = forwards?.filter((f) => f.state === 'active').length ?? 0
  const failed = forwards?.some((f) => f.state === 'failed')
  return (
    <button
      type="button"
      className={`status-button forwards ${failed ? 'failed' : ''}`}
      title={failed ? `${t('forwards')}: ${t('forwardFailed')}` : t('forwards')}
      onClick={() => openForwards(profile)}
    >
      {failed ? <TriangleAlert size={13} /> : <Cable size={14} />}
      {active > 0 && active}
    </button>
  )
}

export function StatusBar() {
  const t = useT()
  const session = useStore((s) => s.sessions[s.activeSession ?? ''])
  const stats = session?.stats
  const memory = stats ? (stats.memUsed / (stats.memTotal || 1)) * 100 : 0
  const disk = stats ? (stats.diskUsed / (stats.diskTotal || 1)) * 100 : 0

  return (
    <footer className="statusbar">
      {session && (
        <div className="status-server">
          <span
            className={`dot ${session.status}`}
            style={{ '--dot': session.profile.color } as React.CSSProperties}
          />
          <strong>{session.info?.hostname || targetOf(session.profile)}</strong>
          <span className="muted">
            {session.status === 'connected'
              ? session.info?.os
              : t(session.status === 'connecting' ? 'connecting' : 'disconnected')}
          </span>
        </div>
      )}
      <span className="spacer" />
      {session?.status === 'connected' && session.info && !stats && (
        <span className="muted">{t('noStats')}</span>
      )}
      {session && stats && (
        <>
          <Meter
            icon={<Cpu size={13} />}
            label={t('cpu')}
            percent={stats.cpu}
            value={stats.cpu === undefined ? '…' : `${Math.round(stats.cpu)} %`}
            tooltip={`${t('cores', stats.cores)} · ${t('load')} ${stats.load.map((l) => l.toFixed(2)).join(' / ')}`}
          >
            <Sparkline
              values={session.history.map((h) => h.cpu)}
              label={`${t('cpu')} ${Math.round(stats.cpu ?? 0)} %`}
            />
          </Meter>
          <Meter
            icon={<MemoryStick size={13} />}
            label={t('memory')}
            percent={memory}
            value={`${formatBytes(stats.memUsed)} / ${formatBytes(stats.memTotal)}`}
            tooltip={`${t('memory')} ${Math.round(memory)} %${
              stats.swapTotal
                ? ` · ${t('swap')} ${formatBytes(stats.swapUsed)} / ${formatBytes(stats.swapTotal)}`
                : ''
            }`}
          >
            <Bar percent={memory} />
          </Meter>
          {stats.diskTotal > 0 && (
            <Meter
              icon={<HardDrive size={13} />}
              label={t('disk')}
              percent={disk}
              value={`${Math.round(disk)} %`}
              tooltip={`/ · ${formatBytes(stats.diskUsed)} / ${formatBytes(stats.diskTotal)}`}
            />
          )}
          {stats.network && (
            <div
              className="meter network"
              title={`${t('network')} · ${t('received')} ${rate(stats.network.received)} · ${t('sent')} ${rate(stats.network.sent)}`}
            >
              <ArrowDown size={13} />
              <span className="meter-value">{rate(stats.network.received)}</span>
              <ArrowUp size={13} />
              <span className="meter-value">{rate(stats.network.sent)}</span>
            </div>
          )}
          <div className="meter uptime" title={t('uptime')}>
            <Timer size={13} />
            <span className="meter-value">{formatUptime(stats.uptime)}</span>
          </div>
        </>
      )}
      <div className="status-actions">
        {session && isDesktop(session.profile) && session.status === 'connected' && (
          <button
            type="button"
            className="status-button"
            title={t('sendCtrlAltDel')}
            onClick={() => terminals.get(session.id)?.sendCtrlAltDel?.()}
          >
            <Keyboard size={14} /> Ctrl+Alt+Del
          </button>
        )}
        {session && !session.profile.local && !isDesktop(session.profile) && (
          <Forwards profile={session.profile} />
        )}
        <Transfers />
      </div>
    </footer>
  )
}
