import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { type Person, useApi } from '../api.ts'
import { GiveDeviceModal, PersonModal } from '../components/modals.tsx'
import { OffboardModal, ReinstateModal } from '../components/offboard.tsx'
import { BandPill, specLine } from '../components/replacement.tsx'
import { EmptyState, NoMatchRow, SkeletonRows } from '../components/states.tsx'
import { Avatar, ErrorBar } from '../components/ui.tsx'
import { shortDate, sortText } from '../format.ts'
import { t } from '../i18n.ts'
import { devicePath } from './Devices.tsx'

type Filter = 'active' | 'noNotebook' | 'leaving' | 'left'

type Dialog = { type: 'add' } | { type: 'edit'; person: Person } | { type: 'give'; person: Person } | { type: 'offboard'; person: Person } | { type: 'reinstate'; person: Person }

function PersonMenu({ person, onGive, onEdit, onOffboard }: { person: Person; onGive: () => void; onEdit: () => void; onOffboard: () => void }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  const pick = (action: () => void) => () => {
    setOpen(false)
    action()
  }
  return (
    <div className="rel" ref={box}>
      <button type="button" className="btn sm ghost" aria-haspopup="menu" aria-expanded={open} aria-label={person.name} onClick={() => setOpen(!open)}>
        •••
      </button>
      {open && (
        <div className="card menu" role="menu">
          <div className="in">
            <button type="button" role="menuitem" onClick={pick(onGive)}>
              {t.people.menu.give}
            </button>
            <button type="button" role="menuitem" onClick={pick(onEdit)}>
              {t.people.menu.edit}
            </button>
            <button type="button" role="menuitem" className="danger" onClick={pick(onOffboard)}>
              {t.people.menu.offboard}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export function People() {
  const { data, error, reload } = useApi<Person[]>('/api/people?all=1', 15_000)
  const [filter, setFilter] = useState<Filter>('active')
  const [search, setSearch] = useState('')
  const [area, setArea] = useState('')
  const [dialog, setDialog] = useState<Dialog | null>(null)

  const people = data ?? []
  const inCompany = (person: Person) => person.status !== 'left'
  const matches: Record<Filter, (person: Person) => boolean> = {
    active: inCompany,
    noNotebook: (person) => inCompany(person) && !person.notebook,
    leaving: (person) => person.status === 'leaving',
    left: (person) => person.status === 'left',
  }
  const counts = Object.fromEntries((Object.keys(matches) as Filter[]).map((option) => [option, people.filter(matches[option]).length])) as Record<Filter, number>
  const areas = [...new Set(people.flatMap((person) => (person.area ? [person.area] : [])))].sort(sortText)
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return people.filter(
      (person) =>
        matches[filter](person) &&
        (!area || person.area === area) &&
        (!needle || [person.name, person.area ?? '', person.email ?? '', person.role ?? '', person.notebook?.title ?? ''].some((text) => text.toLowerCase().includes(needle))),
    )
  }, [people, filter, search, area])

  const handle = (person: Person) => {
    if (person.status === 'left') return [person.role, person.lastDay ? t.people.leftOn(shortDate(person.lastDay)) : null].filter(Boolean).join(' · ')
    if (person.status === 'leaving' && person.lastDay) return t.people.lastDay(shortDate(person.lastDay))
    if (person.role) return person.joinedOn ? `${person.role} · ${t.people.joined(shortDate(person.joinedOn))}` : person.role
    const id = person.email ? `@${person.email.split('@')[0]}` : ''
    return person.joinedOn ? [id, t.people.joined(shortDate(person.joinedOn))].filter(Boolean).join(' · ') : id
  }

  return (
    <div className="page-people">
      <div className="ph">
        <div>
          <h1>{t.people.title}</h1>
          <p>{t.people.lead}</p>
        </div>
        <div className="actions">
          <button type="button" className="btn primary" onClick={() => setDialog({ type: 'add' })}>
            {t.people.add}
          </button>
        </div>
      </div>

      <ErrorBar message={error && t.common.failed(error)} />

      <div className="toolbar">
        <div className="seg" role="group">
          {(['active', 'noNotebook', 'leaving', 'left'] as const).map((option) => (
            <button key={option} type="button" className={filter === option ? 'on' : ''} aria-pressed={filter === option} onClick={() => setFilter(option)}>
              {t.people[option]} {data && <span className="n">{counts[option]}</span>}
            </button>
          ))}
        </div>
        {areas.length > 0 && (
          <select className="input filter" value={area} onChange={(event) => setArea(event.target.value)} aria-label={t.people.areaAny}>
            <option value="">{t.people.areaAny}</option>
            {areas.map((option) => (
              <option key={option} value={option}>
                {t.people.areaLabel(option)}
              </option>
            ))}
          </select>
        )}
        <input
          className="input search"
          style={{ marginLeft: 'auto', width: 240 }}
          placeholder={t.people.search}
          aria-label={t.people.search}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>

      <div className="card">
        {data && people.length === 0 ? (
          <EmptyState
            title={t.people.emptyTitle}
            hint={t.people.emptyHint}
            action={
              <button type="button" className="btn primary" onClick={() => setDialog({ type: 'add' })}>
                {t.people.add}
              </button>
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  {t.people.columns.map((column, index) => (
                    <th key={index}>{column}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {!data && !error && <SkeletonRows columns={7} />}
                {data && shown.length === 0 && (
                  <NoMatchRow
                    columns={7}
                    title={t.people.noMatch}
                    onClear={
                      search || area || filter !== 'active'
                        ? () => {
                            setSearch('')
                            setArea('')
                            setFilter('active')
                          }
                        : undefined
                    }
                  />
                )}
                {shown.map((person) => (
                  <tr key={person.id}>
                    <td>
                      <div className="who">
                        <Avatar name={person.name} />
                        <div>
                          <b>
                            <Link to={`/people/${person.id}`}>{person.name}</Link>
                          </b>
                          <span>{handle(person)}</span>
                        </div>
                      </div>
                    </td>
                    <td>{person.area ?? t.common.dash}</td>
                    <td>
                      {person.notebook ? (
                        <Link className="nb" to={`/inventory/${person.notebook.id}`}>
                          {person.notebook.app && <i className="d" />}
                          {person.notebook.title}
                          <span>{specLine(person.notebook.specs) || t.common.dash}</span>
                        </Link>
                      ) : (
                        <span className="nb none">{t.people.withoutNotebook}</span>
                      )}
                    </td>
                    <td>{person.notebook ? <BandPill replacement={person.notebook.replacement} /> : <span className="nil">{t.common.dash}</span>}</td>
                    <td>
                      {person.peripherals.length > 0 ? (
                        <div className="periph">
                          {person.peripherals.map((name, index) => (
                            <span key={`${name}-${index}`}>{name}</span>
                          ))}
                        </div>
                      ) : (
                        <span className="nil">{t.common.none}</span>
                      )}
                    </td>
                    <td>
                      {person.devices.length > 0 ? (
                        <div className="devs">
                          {person.devices.map((device) => (
                            <Link
                              key={device.id}
                              to={devicePath(device.id)}
                              className={`chip${device.state === 'lost' ? ' lost' : device.online ? '' : ' off'}`}
                            >
                              <span className="d" />
                              {device.name}
                              {device.state === 'lost' ? ` · ${t.people.lost}` : device.state === 'to_collect' ? ` · ${t.people.toCollect}` : ''}
                            </Link>
                          ))}
                        </div>
                      ) : person.status === 'left' ? (
                        <span className="nil">{t.common.dash}</span>
                      ) : (
                        <div className="no-dev">
                          <span className="muted">{t.common.none}</span>
                          <button type="button" className="btn sm" onClick={() => setDialog({ type: 'give', person })}>
                            {t.people.give}
                          </button>
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {person.status === 'left' ? (
                        person.holding > 0 ? <span className="pill warn">{t.people.stillHas(person.holding)}</span> : <span className="pill">{t.people.leftPill}</span>
                      ) : person.status === 'leaving' ? (
                        <button type="button" className="pill warn pill-btn" title={t.offboard.reinstate} onClick={() => setDialog({ type: 'reinstate', person })}>
                          {t.people.leavingPill}
                        </button>
                      ) : (
                        <PersonMenu
                          person={person}
                          onGive={() => setDialog({ type: 'give', person })}
                          onEdit={() => setDialog({ type: 'edit', person })}
                          onOffboard={() => setDialog({ type: 'offboard', person })}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {dialog?.type === 'add' && <PersonModal onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog?.type === 'edit' && <PersonModal person={dialog.person} onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog?.type === 'give' && <GiveDeviceModal person={dialog.person} onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog?.type === 'offboard' && <OffboardModal person={dialog.person} holding={dialog.person.holding} onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog?.type === 'reinstate' && <ReinstateModal person={dialog.person} onClose={() => setDialog(null)} onSaved={reload} />}
    </div>
  )
}
