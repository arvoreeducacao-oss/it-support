import { type ReactNode, useState } from 'react'
import { Link, useParams } from 'react-router'
import { type InventoryList, type PersonTimeline, type TermSettings, type TimelineEvent, type TimelineItem, api, useApi } from '../api.ts'
import { TermNotice } from '../components/inventory.tsx'
import { WhoNote, useSubmit } from '../components/modals.tsx'
import { Avatar, ErrorBar, ItemKindIcon, Modal } from '../components/ui.tsx'
import { dayDate, firstName, shortDate, when } from '../format.ts'
import { t } from '../i18n.ts'
import { itemPath, itemTitle } from './Inventory.tsx'
import { PageSkeleton } from '../components/states.tsx'
import { OffboardModal, ReinstateModal } from '../components/offboard.tsx'

type Filter = 'all' | 'items' | 'terms'

const TERM_TONE: Record<string, string> = { accepted: 'ok', pending: 'wait', problem: 'wait' }

function nameOf(item: TimelineItem): string {
  return item.title ?? t.itemKind[item.kind]
}

function eventDay(at: string): string {
  return at.length === 10 ? shortDate(`${at}T12:00:00`) : when(at)
}

function matches(event: TimelineEvent, filter: Filter): boolean {
  if (filter === 'items') return event.kind === 'received' || event.kind === 'returned' || event.kind === 'part'
  if (filter === 'terms') return event.kind === 'received' && event.term !== null
  return true
}

function Icon({ kind }: { kind: TimelineEvent['kind'] }) {
  const paths: Record<TimelineEvent['kind'], ReactNode> = {
    received: <path d="M12 5v14M5 12l7 7 7-7" />,
    returned: <path d="M12 19V5M5 12l7-7 7 7" />,
    part: <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z" />,
    joined: (
      <>
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21a8 8 0 0 1 16 0" />
      </>
    ),
  }
  const tone = { received: 'in', returned: 'out', part: '', joined: '' }[kind]
  return (
    <span className={`k${tone ? ` ${tone}` : ''}`} aria-hidden="true">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        {paths[kind]}
      </svg>
    </span>
  )
}

function ItemLink({ item }: { item: TimelineItem }) {
  return <Link to={itemPath(item.id)}>{nameOf(item)}</Link>
}

function EventText({ event }: { event: TimelineEvent }) {
  if (event.kind === 'received') {
    const sub = [
      event.item.tag,
      event.givenByName ? t.person.givenBy(firstName(event.givenByName)) : null,
      event.previousHolder ? t.person.wasOf(event.previousHolder) : null,
      event.loan && event.dueOn ? t.person.loanUntil(dayDate(event.dueOn)) : null,
      event.term ? t.person.termLine[event.term] : null,
    ]
    return (
      <>
        <b>
          {event.loan ? t.person.gotLoan('') : t.person.gotItem('')}
          <ItemLink item={event.item} />
        </b>
        <span>{sub.filter(Boolean).join(' · ')}</span>
      </>
    )
  }
  if (event.kind === 'returned') {
    const condition = event.condition === 'damaged' ? t.person.returnedDamaged(event.note ?? '') : event.condition === 'ok' ? t.person.returnedOk : null
    return (
      <>
        <b>
          {t.person.gaveBack('')}
          <ItemLink item={event.item} />
        </b>
        <span>{[event.item.tag, condition].filter(Boolean).join(' · ')}</span>
      </>
    )
  }
  if (event.kind === 'part') {
    return (
      <>
        <b>
          {t.person.partSwap(t.partKind[event.part] ?? event.part, '')}
          <ItemLink item={event.item} />
        </b>
        <span>
          {[[event.removed, event.installed].filter(Boolean).join(' → '), event.item.tag].filter(Boolean).join(' · ')}
        </span>
      </>
    )
  }
  return (
    <>
      <b>{t.person.joined(event.area)}</b>
      {event.byName && <span>{t.person.addedBy(firstName(event.byName))}</span>}
    </>
  )
}

function GiveItemModal({ person, onClose, onSaved }: { person: { id: number; name: string }; onClose: () => void; onSaved: () => void }) {
  const list = useApi<InventoryList>('/api/inventory')
  const terms = useApi<TermSettings>('/api/settings/terms')
  const [itemId, setItemId] = useState('')
  const [loan, setLoan] = useState(false)
  const [dueOn, setDueOn] = useState('')
  const { busy, error, run } = useSubmit()
  const stock = (list.data?.items ?? []).filter((item) => item.state === 'in_stock')
  const ready = itemId && (!loan || dueOn)

  const save = () =>
    run(async () => {
      await api.post(`/api/inventory/${itemId}/hand-over`, { personId: person.id, kind: loan ? 'loan' : 'delivery', dueOn: loan ? dueOn : null })
      onSaved()
      onClose()
    })

  return (
    <Modal
      label={t.handOver.kind}
      title={t.person.giveTitle(firstName(person.name))}
      lead={t.person.giveLead}
      onClose={onClose}
      footer={
        <>
          <WhoNote />
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || !ready} onClick={save}>
            {t.handOver.save}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="give-item">{t.person.giveItem}</label>
        <select id="give-item" className="input" value={itemId} onChange={(event) => setItemId(event.target.value)}>
          <option value="" disabled>
            {stock.length ? t.person.giveItem : t.person.giveNone}
          </option>
          {stock.map((item) => (
            <option key={item.id} value={item.id}>
              {[itemTitle(item), item.tag].filter(Boolean).join(' · ')}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <div className="seg" role="group">
          {[false, true].map((option) => (
            <button key={String(option)} type="button" className={loan === option ? 'on' : ''} aria-pressed={loan === option} onClick={() => setLoan(option)}>
              {option ? t.handOver.loan : t.handOver.delivery}
            </button>
          ))}
        </div>
      </div>
      {loan && (
        <div className="field">
          <label htmlFor="give-due">{t.handOver.dueOn}</label>
          <input id="give-due" className="input" type="date" value={dueOn} onChange={(event) => setDueOn(event.target.value)} />
        </div>
      )}
      {terms.data?.enabled && <TermNotice settings={terms.data} receiver={person} returner={null} />}
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function Person() {
  const { id = '' } = useParams()
  const { data, error, reload } = useApi<PersonTimeline>(`/api/people/${encodeURIComponent(id)}/timeline`, 30_000)
  const [filter, setFilter] = useState<Filter>('all')
  const [giving, setGiving] = useState(false)
  const [leaving, setLeaving] = useState<'offboard' | 'reinstate' | null>(null)

  if (!data) {
    return (
      <div className="page-person">
        <ErrorBar message={error && t.common.failed(error)} />
        {!error && <PageSkeleton />}
      </div>
    )
  }

  const { person, items, totals, events } = data
  const shown = events.filter((event) => matches(event, filter))
  const first = firstName(person.name)
  let year = ''

  return (
    <div className="page-person">
      <div className="crumb">
        <Link to="/people">{t.person.crumb}</Link> / {person.name}
      </div>
      <div className="ph">
        <div className="who head">
          <Avatar name={person.name} large />
          <div>
            <h1>{person.name}</h1>
            <p>{[person.role, person.area, person.email, person.joinedOn ? t.person.since(dayDate(person.joinedOn)) : null].filter(Boolean).join(' · ')}</p>
          </div>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={() => setGiving(true)}>
            {t.person.give}
          </button>
          {person.status === 'active' ? (
            <button type="button" className="btn danger" onClick={() => setLeaving('offboard')}>
              {t.person.offboard}
            </button>
          ) : (
            <button type="button" className="btn" onClick={() => setLeaving('reinstate')}>
              {t.offboard.reinstate}
            </button>
          )}
        </div>
      </div>

      <ErrorBar message={error && t.common.failed(error)} />

      {person.status !== 'active' && (
        <div className={`status-bar${person.status === 'left' ? ' left' : ''}`}>
          {person.status === 'leaving' && person.lastDay ? t.offboard.leaving(dayDate(person.lastDay)) : t.offboard.left(person.lastDay ? dayDate(person.lastDay) : null)}
        </div>
      )}

      <div className="grid">
        <div className="col">
          <section className="card">
            <div className="card-h">
              <h2>{t.person.now(first)}</h2>
              <span className="c">{t.person.itemsCount(items.length)}</span>
            </div>
            {items.length === 0 && <p className="empty-note">{t.person.nothing}</p>}
            {items.map((item) => (
              <Link className="hold" key={item.id} to={itemPath(item.id)}>
                <span className="ic">
                  <ItemKindIcon kind={item.kind} />
                </span>
                <div>
                  <b>{itemTitle(item)}</b>
                  <span className="s">{[item.tag, item.device?.name, item.holding ? t.person.since2(dayDate(item.holding.since)) : null].filter(Boolean).join(' · ')}</span>
                </div>
                {item.term && TERM_TONE[item.term] && <span className={`t ${TERM_TONE[item.term]}`}>{t.person.termLine[item.term]}</span>}
              </Link>
            ))}
          </section>
          <section className="card">
            <div className="card-h">
              <h2>{t.person.numbers}</h2>
            </div>
            <div className="sum">
              <div>
                <b>{totals.received}</b>
                <span>{t.person.received(totals.received)}</span>
              </div>
              <div>
                <b>{totals.returned}</b>
                <span>{t.person.returned(totals.returned)}</span>
              </div>
            </div>
          </section>
        </div>

        <section className="card timeline">
          <div className="tl-h">
            <h2>{t.person.timeline}</h2>
            <div className="seg" role="group">
              {(['all', 'items', 'terms'] as const).map((option) => (
                <button key={option} type="button" className={filter === option ? 'on' : ''} aria-pressed={filter === option} onClick={() => setFilter(option)}>
                  {t.person.filters[option]}
                </button>
              ))}
            </div>
          </div>
          {shown.length === 0 && <p className="empty-note">{t.person.empty}</p>}
          {shown.map((event, index) => {
            const eventYear = event.at.slice(0, 4)
            const header = eventYear !== year
            year = eventYear
            return (
              <div key={`${event.kind}-${event.at}-${index}`}>
                {header && <div className="yr">{eventYear}</div>}
                <div className="ev">
                  <span className="w">{eventDay(event.at)}</span>
                  <Icon kind={event.kind} />
                  <div className="x">
                    <EventText event={event} />
                  </div>
                </div>
              </div>
            )
          })}
        </section>
      </div>

      {giving && <GiveItemModal person={person} onClose={() => setGiving(false)} onSaved={reload} />}
      {leaving === 'offboard' && (
        <OffboardModal
          person={person}
          holding={items.filter((item) => item.state === 'in_use' || item.state === 'on_loan').length}
          onClose={() => setLeaving(null)}
          onSaved={reload}
        />
      )}
      {leaving === 'reinstate' && <ReinstateModal person={person} onClose={() => setLeaving(null)} onSaved={reload} />}
    </div>
  )
}
