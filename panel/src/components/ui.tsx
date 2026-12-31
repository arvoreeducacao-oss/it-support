import { type ReactNode, useEffect, useId, useRef } from 'react'
import type { Device, DeviceKind, DeviceState, Health, ItemKind, ItemState } from '../api.ts'
import { connection, healthText, initials, meterWidth } from '../format.ts'
import { t } from '../i18n.ts'

export function PcIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="12" rx="1.5" />
      <path d="M1.5 19.5h21" />
    </svg>
  )
}

export function PhoneIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <rect x="6" y="2.5" width="12" height="19" rx="2.5" />
      <path d="M10.5 18.5h3" />
    </svg>
  )
}

export function MacIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4.5" y="4" width="15" height="10" rx="1.5" />
      <path d="M2 18.5h20l-1.5-3.5h-17L2 18.5Z" />
    </svg>
  )
}

export function LinuxIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4.5" width="18" height="15" rx="1.5" />
      <path d="m7 10 3 2.5L7 15M12.5 15H17" />
    </svg>
  )
}

const KIND_ICONS: Record<DeviceKind, (props: { size?: number }) => ReactNode> = { pc: PcIcon, phone: PhoneIcon, mac: MacIcon, linux: LinuxIcon }

export function KindIcon({ kind, size }: { kind: DeviceKind; size?: number }) {
  const Icon = KIND_ICONS[kind]
  return <Icon size={size} />
}

const ITEM_PATHS: Partial<Record<ItemKind, ReactNode>> = {
  monitor: (
    <>
      <rect x="2.5" y="3.5" width="19" height="13" rx="1.5" />
      <path d="M9 20.5h6M12 16.5v4" />
    </>
  ),
  peripheral: (
    <>
      <path d="M4 14v-2a8 8 0 0 1 16 0v2" />
      <rect x="3" y="14" width="4" height="6" rx="1.5" />
      <rect x="17" y="14" width="4" height="6" rx="1.5" />
    </>
  ),
  furniture: (
    <>
      <path d="M7 3.5h10v8H7z" />
      <path d="M5 11.5h14M12 11.5v6M7 21l5-3.5 5 3.5" />
    </>
  ),
  chip: (
    <>
      <path d="M7 2.5h7l4.5 4.5v14.5h-11.5z" />
      <rect x="9.5" y="11" width="6" height="7" rx="1" />
    </>
  ),
  other: (
    <>
      <rect x="3.5" y="7" width="17" height="13" rx="1.5" />
      <path d="M3.5 11h17M9 3.5h6" />
    </>
  ),
}

export function ItemKindIcon({ kind, size = 16 }: { kind: ItemKind; size?: number }) {
  if (kind === 'computer') return <PcIcon size={size} />
  if (kind === 'phone') return <PhoneIcon size={size} />
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      {ITEM_PATHS[kind]}
    </svg>
  )
}

export function CheckIcon({ stroke = '#f7f7f4', size = 22 }: { stroke?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M5 12.5 10 17.5 19 7" />
    </svg>
  )
}

export function AlertIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--crimson-ink)" strokeWidth="1.8" strokeLinecap="round" style={{ flex: 'none' }} aria-hidden="true">
      <path d="M12 3 2.5 20h19L12 3Z" />
      <path d="M12 10v4.5M12 17.5v.01" />
    </svg>
  )
}

export function Avatar({ name, large, ai }: { name: string; large?: boolean; ai?: boolean }) {
  return <span className={`av${large ? ' lg' : ''}${ai ? ' ai' : ''}`}>{ai ? t.common.ai : initials(name)}</span>
}

const STATE_TONE: Record<DeviceState, string> = { in_use: 'ok', in_stock: '', lost: 'bad', to_collect: 'warn' }

export function DevicePill({ device, tall }: { device: Device; tall?: boolean }) {
  if (!device.recognized) {
    return (
      <span className="pill bad" style={tall ? { height: 34, padding: '0 12px' } : undefined}>
        <span className="d" />
        {t.unrecognized}
      </span>
    )
  }
  return <StatePill state={device.state} tall={tall} />
}

export function GuardMissingPill({ tall }: { tall?: boolean }) {
  return (
    <span className="pill warn" title={t.guardMissingHint} style={tall ? { height: 34, padding: '0 12px' } : undefined}>
      <span className="d" />
      {t.guardMissing}
    </span>
  )
}

export function StatePill({ state, tall }: { state: DeviceState; tall?: boolean }) {
  return (
    <span className={`pill ${STATE_TONE[state]}`} style={tall ? { height: 34, padding: '0 12px' } : undefined}>
      {state === 'lost' && <span className="d" />}
      {t.state[state]}
    </span>
  )
}

const ITEM_STATE_TONE: Record<ItemState, string> = { ...STATE_TONE, on_loan: 'hot', in_repair: 'warn', disposed: '' }

export function ItemStatePill({ state, tall }: { state: ItemState; tall?: boolean }) {
  return (
    <span className={`pill ${ITEM_STATE_TONE[state]}`} style={tall ? { height: 34, padding: '0 12px' } : undefined}>
      {state === 'lost' && <span className="d" />}
      {t.itemState[state]}
    </span>
  )
}

export function HealthCell({ health }: { health: Health | null }) {
  if (!health) return <div className="health muted">{t.devices.noReading}</div>
  return (
    <div className="health">
      <div className={`meter ${health.level === 'ok' ? '' : health.level}`}>
        <i style={{ width: `${meterWidth(health)}%` }} />
      </div>
      {healthText(health)}
    </div>
  )
}

export function Connection({ device }: { device: Device }) {
  return (
    <span className={`conn${device.online ? '' : ' off'}`}>
      <span className="d" />
      {connection(device)}
    </span>
  )
}

export function Modal({
  label,
  tone,
  title,
  lead,
  children,
  footer,
  onClose,
}: {
  label: string
  tone?: 'bad' | 'warn' | 'hot' | 'ok'
  title: string
  lead?: ReactNode
  children?: ReactNode
  footer: ReactNode
  onClose: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  const titleId = useId()
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const first = box.current?.querySelector<HTMLElement>('input, textarea, select, button.primary, button')
    first?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const scrims = document.querySelectorAll('.scrim')
      if (scrims[scrims.length - 1] === box.current?.parentElement) close.current()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      previous?.focus()
    }
  }, [])
  return (
    <div className="scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={box}>
        <div className="mh">
          <span className={`kind ${tone ?? ''}`}>{label}</span>
          <h2 id={titleId}>{title}</h2>
          {lead && <p className="muted">{lead}</p>}
        </div>
        {children && <div className="mb">{children}</div>}
        <div className="mf">{footer}</div>
      </div>
    </div>
  )
}

export function ErrorBar({ message }: { message: string | null | undefined }) {
  if (!message) return null
  return (
    <div className="error-bar" role="alert">
      <AlertIcon />
      {message}
    </div>
  )
}
