import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { type AuditEvent, api } from '../api.ts'
import { EmptyState, SkeletonEvents } from '../components/states.tsx'
import { ErrorBar } from '../components/ui.tsx'
import { auditSentence, hasCommand, importIdOf, isChange, isRead, when } from '../format.ts'
import { t } from '../i18n.ts'
import { devicePath } from './Devices.tsx'

type Filter = 'all' | 'changes' | 'reads'

const PAGE = 50

export function Log() {
  const [params] = useSearchParams()
  const device = params.get('device')
  const [events, setEvents] = useState<AuditEvent[]>([])
  const [done, setDone] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')

  const load = async (before?: number) => {
    try {
      const query = new URLSearchParams({ limit: String(PAGE) })
      if (device) query.set('device', device)
      if (before) query.set('before', String(before))
      const page = await api.get<AuditEvent[]>(`/api/audit?${query}`)
      setEvents((previous) => (before ? [...previous, ...page] : page))
      setDone(page.length < PAGE)
      setLoaded(true)
      setError(null)
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem))
    }
  }

  useEffect(() => {
    void load()
  }, [device])

  const shown = events.filter((event) => filter === 'all' || (filter === 'changes' ? isChange(event) : isRead(event)))

  return (
    <div className="page-log">
      <div className="ph">
        <div>
          <h1>{t.log.title}</h1>
          <p>{t.log.lead}</p>
        </div>
      </div>

      <ErrorBar message={error && t.common.failed(error)} />

      <div className="toolbar">
        <div className="seg" role="group">
          {(['all', 'changes', 'reads'] as const).map((option) => (
            <button key={option} type="button" className={filter === option ? 'on' : ''} aria-pressed={filter === option} onClick={() => setFilter(option)}>
              {t.log[option]}
            </button>
          ))}
        </div>
      </div>

      <section className="card">
        {!loaded && !error && <SkeletonEvents rows={8} />}
        {loaded && shown.length === 0 && <EmptyState icon={events.length === 0 ? 'calm' : 'search'} compact title={events.length === 0 ? t.log.empty : t.log.noMatch} />}
        {shown.map((event) => (
          <div className="ev" key={event.id}>
            <div className="w">{when(event.at, true)}</div>
            <div className="x">
              {auditSentence(event)}{' '}
              {event.deviceName &&
                (event.deviceId ? (
                  <Link className="on" to={devicePath(event.deviceId)}>
                    · {event.deviceName}
                  </Link>
                ) : (
                  <span className="on">· {event.deviceName}</span>
                ))}
              {importIdOf(event) && (
                <Link className="on" to={`/inventory/imports/${importIdOf(event)}`}>
                  {' '}
                  · {t.audit.seeImport}
                </Link>
              )}
              {event.approvedBy && event.action !== 'command approved' && event.action !== 'phone action approved' && (
                <span className="by">{t.audit.approvedBy(event.approverName ?? event.approvedBy)}</span>
              )}
              {hasCommand(event) && event.detail && (
                <details>
                  <summary>{t.log.showCommand}</summary>
                  <div className="cmd">{event.detail}</div>
                </details>
              )}
            </div>
          </div>
        ))}
      </section>

      {!done && events.length > 0 && (
        <div style={{ textAlign: 'center', marginTop: 16 }}>
          <button type="button" className="btn" onClick={() => load(events[events.length - 1].id)}>
            {t.log.more}
          </button>
        </div>
      )}
    </div>
  )
}
