import type { CSSProperties, ReactNode } from 'react'
import { t } from '../i18n.ts'

export function Skeleton({ width, height = 12, round, style }: { width?: number | string; height?: number; round?: boolean; style?: CSSProperties }) {
  return <span className={`sk${round ? ' round' : ''}`} style={{ width, height, ...style }} aria-hidden="true" />
}

const ROW_WIDTHS = ['72%', '54%', '64%', '48%', '58%', '68%']

export function SkeletonRows({ columns, rows = 6 }: { columns: number; rows?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, row) => (
        <tr key={row} className="sk-row" aria-hidden="true">
          {Array.from({ length: columns }, (_, column) => (
            <td key={column}>
              {column === 0 ? (
                <div className="row">
                  <Skeleton width={30} height={30} />
                  <div className="sk-lines">
                    <Skeleton width={ROW_WIDTHS[row % ROW_WIDTHS.length]} style={{ minWidth: 90 }} />
                    <Skeleton width="40%" height={10} style={{ minWidth: 60 }} />
                  </div>
                </div>
              ) : (
                <Skeleton width={ROW_WIDTHS[(row + column) % ROW_WIDTHS.length]} style={{ minWidth: 40 }} />
              )}
            </td>
          ))}
        </tr>
      ))}
    </>
  )
}

export function SkeletonList({ rows = 3 }: { rows?: number }) {
  return (
    <div role="status" aria-label={t.common.loading}>
      {Array.from({ length: rows }, (_, row) => (
        <div className="list-i" key={row} aria-hidden="true">
          <Skeleton width={28} height={28} round />
          <div className="body sk-lines">
            <Skeleton width={110} height={10} />
            <Skeleton width={ROW_WIDTHS[row % ROW_WIDTHS.length]} height={14} />
            <Skeleton width="38%" height={10} />
          </div>
          <Skeleton width={96} height={28} />
        </div>
      ))}
    </div>
  )
}

export function SkeletonEvents({ rows = 4 }: { rows?: number }) {
  return (
    <div role="status" aria-label={t.common.loading}>
      {Array.from({ length: rows }, (_, row) => (
        <div className="ev" key={row} aria-hidden="true">
          <Skeleton width={38} height={10} style={{ marginTop: 4 }} />
          <Skeleton width={ROW_WIDTHS[row % ROW_WIDTHS.length]} height={14} style={{ marginTop: 2 }} />
        </div>
      ))}
    </div>
  )
}

export function PageSkeleton() {
  return (
    <div className="page-skeleton" role="status" aria-label={t.common.loading}>
      <Skeleton width={140} height={10} style={{ marginBottom: 14 }} />
      <div className="row" style={{ gap: 14, marginBottom: 28 }}>
        <Skeleton width={44} height={44} round />
        <div className="sk-lines" style={{ flex: 1 }}>
          <Skeleton width="34%" height={26} style={{ minWidth: 180 }} />
          <Skeleton width="52%" height={13} style={{ minWidth: 220 }} />
        </div>
      </div>
      <div className="sk-grid">
        <div className="card sk-card">
          {Array.from({ length: 5 }, (_, row) => (
            <div className="sk-fact" key={row}>
              <Skeleton width={90} height={11} />
              <Skeleton width={ROW_WIDTHS[row % ROW_WIDTHS.length]} height={11} style={{ maxWidth: 140 }} />
            </div>
          ))}
        </div>
        <div className="card sk-card">
          <Skeleton width={160} height={15} style={{ marginBottom: 18 }} />
          {Array.from({ length: 4 }, (_, row) => (
            <div className="sk-lines" key={row} style={{ marginBottom: 16 }}>
              <Skeleton width={ROW_WIDTHS[(row + 2) % ROW_WIDTHS.length]} height={13} />
              <Skeleton width="36%" height={10} />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

export function ShellSkeleton() {
  return (
    <div className="app" role="status" aria-label={t.common.loading}>
      <aside className="side" aria-hidden="true">
        <div className="brand">
          <span className="dot" />
          {t.brand}
        </div>
        <div className="sk-nav">
          {[78, 64, 70, 74, 58, 62].map((width, index) => (
            <Skeleton key={index} width={`${width}%`} height={12} />
          ))}
        </div>
      </aside>
      <main className="main" aria-hidden="true">
        <Skeleton width={220} height={30} style={{ marginBottom: 10 }} />
        <Skeleton width={180} height={14} style={{ marginBottom: 28 }} />
        <div className="kpis">
          {Array.from({ length: 4 }, (_, index) => (
            <div className="tile" key={index}>
              <Skeleton width="60%" height={10} />
              <Skeleton width={52} height={30} style={{ margin: '10px 0 8px' }} />
              <Skeleton width="80%" height={10} />
            </div>
          ))}
        </div>
      </main>
    </div>
  )
}

export function EmptyIcon({ kind }: { kind: 'search' | 'calm' | 'list' }) {
  return (
    <span className="empty-ic" aria-hidden="true">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {kind === 'search' ? (
          <>
            <circle cx="11" cy="11" r="6.5" />
            <path d="m20 20-4.2-4.2" />
          </>
        ) : kind === 'calm' ? (
          <path d="M5 12.5 10 17.5 19 7" />
        ) : (
          <>
            <rect x="4" y="4" width="16" height="16" rx="2" />
            <path d="M8 9h8M8 13h8M8 17h5" />
          </>
        )}
      </svg>
    </span>
  )
}

export function EmptyState({
  icon = 'list',
  title,
  hint,
  action,
  compact,
}: {
  icon?: 'search' | 'calm' | 'list'
  title: string
  hint?: ReactNode
  action?: ReactNode
  compact?: boolean
}) {
  return (
    <div className={`empty${compact ? ' compact' : ''}`}>
      <EmptyIcon kind={icon} />
      <b>{title}</b>
      {hint && <span className="empty-hint">{hint}</span>}
      {action && <div className="empty-act">{action}</div>}
    </div>
  )
}

export function NoMatchRow({ columns, title, onClear }: { columns: number; title: string; onClear?: () => void }) {
  return (
    <tr className="no-hover">
      <td colSpan={columns}>
        <EmptyState
          icon="search"
          compact
          title={title}
          action={
            onClear && (
              <button type="button" className="btn sm" onClick={onClear}>
                {t.common.clearFilters}
              </button>
            )
          }
        />
      </td>
    </tr>
  )
}
