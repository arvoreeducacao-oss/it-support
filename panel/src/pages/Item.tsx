import { type ReactNode, useState } from 'react'
import { Link, useParams } from 'react-router'
import { type Complaint, type Holding, type InventoryDetail, type InventoryItem, type Part, type Term, api, useApi } from '../api.ts'
import { HandOverModal, PartModal, StateModal } from '../components/inventory.tsx'
import { partLabel } from '../components/replacement.tsx'
import { Avatar, ErrorBar, HealthCell, ItemKindIcon, ItemStatePill } from '../components/ui.tsx'
import { ago, auditSentence, dayDate, money, shortDate, when } from '../format.ts'
import { t } from '../i18n.ts'
import { devicePath } from './Devices.tsx'
import { itemPath, itemTitle } from './Inventory.tsx'
import { PageSkeleton } from '../components/states.tsx'

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="facts">
      {rows.map(([label, value], index) => (
        <div key={`${label}-${index}`}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function serialText(item: InventoryItem): ReactNode {
  if (item.serial) {
    return (
      <>
        <span className="mono">{item.serial}</span>
        {item.device && <span className="tag">{t.item.serialFromApp}</span>}
      </>
    )
  }
  if (item.kind === 'phone' && item.device) return <span className="muted">{t.item.serialPhone}</span>
  if (item.kind === 'computer' && item.device) return <span className="muted">{t.item.serialNotYet}</span>
  return t.common.dash
}

function linkSentence(item: InventoryItem): ReactNode {
  if (!item.link) return null
  const on = item.link.at ? ` ${t.item.linkedOn(shortDate(item.link.at))}` : '.'
  if (item.link.reason === 'serial') {
    return (
      <>
        <b>{t.item.linkedBySerial}</b>
        {on} {item.serial && t.item.linkedSerial(item.serial)}
      </>
    )
  }
  const title = item.link.reason === 'app' ? t.item.linkedByApp : item.link.reason === 'enrollment' ? t.item.linkedByEnrollment : t.item.linkedByOperator
  return (
    <>
      <b>{title}</b>
      {on}
    </>
  )
}

function LinkedDevice({ item }: { item: InventoryItem }) {
  const device = item.device
  if (!device) return null
  return (
    <section className="card">
      <div className="card-h">
        <h2>{t.item.linked}</h2>
        <span className="c">{t.item.linkedHint}</span>
      </div>
      <div className="linked">
        <div className="top">
          <span className="ic">
            <ItemKindIcon kind={item.kind} />
          </span>
          <div>
            <b>{device.name}</b>
            <span>{device.system ?? t.common.dash}</span>
          </div>
          {device.present && (
            <Link className="btn sm" to={devicePath(device.id)}>
              {t.item.openDevice}
            </Link>
          )}
        </div>
        {device.present ? (
          <div className="stats">
            <span className={`conn${device.online ? '' : ' off'}`}>
              <span className="d" />
              {device.online ? t.time.online : device.lastSeen ? t.time.seenAgo(ago(device.lastSeen)) : t.time.never}
            </span>
            <HealthCell health={device.health} />
          </div>
        ) : (
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            {t.item.deviceGone}
          </p>
        )}
        <div className="match">{linkSentence(item)}</div>
      </div>
    </section>
  )
}

function Purchase({ item }: { item: InventoryItem }) {
  const { purchase, value, warranty } = item
  const rows: [string, ReactNode][] = [
    [t.item.purchasedOn, purchase.on ? dayDate(purchase.on) : t.common.dash],
    [t.item.supplier, purchase.supplier ?? t.common.dash],
    [t.item.invoice, purchase.invoice ?? t.common.dash],
    [t.item.warranty, warranty ? t.item.warrantyUntil(dayDate(warranty.until)) : t.common.dash],
  ]
  return (
    <section className="card">
      <div className="card-h">
        <h2>{t.item.purchase}</h2>
      </div>
      {value && (
        <div className="worth">
          <div className="l">{t.item.valueToday}</div>
          <div className="v">
            {money(value.todayCents)}
            <small>{t.item.paid(money(value.paidCents))}</small>
          </div>
          <div className="bar">
            <i style={{ width: `${Math.round((value.monthsUsed / value.lifeMonths) * 100)}%` }} />
          </div>
          <div className="s">{t.item.depreciation(value.monthsUsed, value.lifeMonths, money(value.monthlyCents))}</div>
        </div>
      )}
      {item.missingPurchase && !purchase.supplier && !purchase.invoice && !warranty ? (
        <p className="empty-note">{t.item.noPurchase}</p>
      ) : (
        <Facts rows={rows} />
      )}
    </section>
  )
}

function pdfLink(term: Term) {
  return (
    <a href={`/api/inventory/terms/${term.id}/pdf`} download>
      {t.item.pdf}
    </a>
  )
}

function TermLine({ delivery, receipt }: { delivery?: Term; receipt?: Term }) {
  const lines: ReactNode[] = []
  if (delivery?.status === 'accepted') {
    lines.push(
      <span className="term ok" key="d">
        {t.item.termAccepted(dayDate(delivery.answeredAt!))}
        {pdfLink(delivery)}
      </span>,
    )
  } else if (delivery?.status === 'pending') {
    lines.push(
      <span className="term warn" key="d">
        {t.item.termPending(dayDate(delivery.createdAt), Boolean(delivery.remindedAt))}
      </span>,
    )
  } else if (delivery?.status === 'problem') {
    lines.push(
      <span className="term warn" key="d">
        {t.item.termProblem}
      </span>,
    )
  } else if (delivery?.status === 'not_sent') {
    lines.push(
      <span className="term" key="d">
        {t.item.termNotSent}
      </span>,
    )
  }
  if (receipt?.status === 'sent') {
    lines.push(
      <span className="term" key="r">
        {t.item.receiptSent}
        {pdfLink(receipt)}
      </span>,
    )
  }
  return <>{lines}</>
}

function chipPhone(item: InventoryItem): ReactNode {
  const phone = item.chip?.inItem
  if (!phone) return <span className="muted">{t.item.inItemNone}</span>
  return <Link to={itemPath(phone.id)}>{[phone.title, phone.tag].filter(Boolean).join(' · ')}</Link>
}

function identityRows(item: InventoryItem): [string, ReactNode][] {
  const tag: [string, ReactNode] = [t.item.tag, item.tag ? <span className="mono">{item.tag}</span> : <span className="muted">{t.item.noTag}</span>]
  const place: [string, ReactNode] = [t.item.place, item.place ?? t.common.dash]
  if (item.kind === 'chip') {
    return [
      [t.item.kind, t.itemKind[item.kind]],
      [t.item.phoneNumber, item.chip?.number ? <span className="mono">{item.chip.number}</span> : t.common.dash],
      [t.item.carrier, item.chip?.carrier ?? t.common.dash],
      [t.item.iccid, item.serial ? <span className="mono">{item.serial}</span> : t.common.dash],
      [t.item.inItem, chipPhone(item)],
      tag,
      place,
    ]
  }
  const chips: [string, ReactNode][] = item.chips.map((chip) => [
    t.item.chips,
    <Link key={chip.id} to={itemPath(chip.id)}>
      {[chip.number, chip.carrier].filter(Boolean).join(' · ') || chip.tag}
    </Link>,
  ])
  return [
    [t.item.kind, t.itemKind[item.kind]],
    [t.item.model, item.model ?? t.common.dash],
    [t.item.serial, serialText(item)],
    tag,
    ...chips,
    place,
    [t.item.costCenter, item.purchase.costCenter ?? t.common.dash],
  ]
}

const COMPLAINTS = Object.keys(t.complaints) as Complaint[]
const COMPLAINT_POINTS: Record<Complaint, number> = { freezes_always: 20, freezes_often: 12, very_slow: 14, broken: 14, software: 10, unfit: 10, low_grade: 12 }

function ReplacementCard({ item, onChanged }: { item: InventoryItem; onChanged: () => void }) {
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const replacement = item.replacement
  const run = async (action: () => Promise<unknown>) => {
    setSaving(true)
    setFailure(null)
    try {
      await action()
      onChanged()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }
  const toggle = (complaint: Complaint) =>
    run(() =>
      api.put(`/api/inventory/${item.id}/complaints`, {
        complaints: item.complaints.includes(complaint) ? item.complaints.filter((other) => other !== complaint) : [...item.complaints, complaint],
      }),
    )
  const complaintPoints = replacement?.parts.filter((part) => part.kind === 'complaint').reduce((sum, part) => sum + part.points, 0) ?? 0
  return (
    <section className="card">
      <div className="card-h">
        <h2>{t.item.replace}</h2>
      </div>
      {item.review && (
        <div className="review-note">
          <span>{t.item.review[item.review]}</span>
          <button type="button" className="btn sm" disabled={saving} onClick={() => run(() => api.delete(`/api/inventory/${item.id}/review`))}>
            {t.item.reviewDone}
          </button>
        </div>
      )}
      {replacement ? (
        <>
          <div className={`score ${replacement.band}`}>
            <div className="top">
              <span className="v">
                {replacement.score}
                <small>{t.item.of100}</small>
              </span>
              <span className={`band ${replacement.band}`}>{t.bands[replacement.band]}</span>
            </div>
            <div className="meter2">
              <i style={{ width: `${replacement.score}%` }} />
            </div>
          </div>
          <div className="score-parts">
            {replacement.parts
              .filter((part) => part.kind !== 'complaint')
              .map((part) => (
                <div key={part.kind}>
                  <span>{partLabel(part)}</span>
                  <b>+{part.points}</b>
                </div>
              ))}
            <div>
              <span>{t.item.complaintsSum}</span>
              <b>+{complaintPoints}</b>
            </div>
          </div>
        </>
      ) : (
        <p className="empty-note">{t.item.noScore}</p>
      )}
      <div className="complaints">
        <h3>{t.item.complaintsTitle}</h3>
        <div className="cbx">
          {COMPLAINTS.map((complaint) => (
            <label key={complaint}>
              <input type="checkbox" checked={item.complaints.includes(complaint)} disabled={saving} onChange={() => toggle(complaint)} />
              {t.complaints[complaint]}
              <em>+{COMPLAINT_POINTS[complaint]}</em>
            </label>
          ))}
        </div>
        {failure && <p className="err">{t.common.failed(failure)}</p>}
      </div>
    </section>
  )
}

function SpecsCard({ item }: { item: InventoryItem }) {
  const specs = item.specs
  if (!specs) return null
  const value = (text: string | number | null) => (text === null || text === '' ? <span className="muted">{t.common.dash}</span> : text)
  return (
    <section className="card">
      <div className="card-h">
        <h2>{t.item.specs}</h2>
        <Link className="r muted" to={`/inventory/${item.id}/edit`} style={{ fontSize: 12 }}>
          {t.item.edit.toLowerCase()}
        </Link>
      </div>
      <Facts
        rows={[
          [t.item.maker, value(specs.maker)],
          [t.item.cpu, value(specs.cpu)],
          [t.item.memory, value(specs.memoryGb ? t.gb(specs.memoryGb) : null)],
          [t.item.storage, value(specs.storageGb ? t.gb(specs.storageGb) : null)],
          [t.item.os, value(specs.os)],
          [t.item.year, value(specs.year)],
        ]}
      />
    </section>
  )
}

function Holders({ holdings, terms }: { holdings: Holding[]; terms: Term[] }) {
  return (
    <section className="card holders">
      <div className="card-h">
        <h2>{t.item.holders}</h2>
        <span className="c">{t.item.holdersCount(new Set(holdings.map((holding) => holding.personName)).size)}</span>
      </div>
      {holdings.map((holding) => {
        const since = dayDate(holding.startedAt)
        const period = holding.endedAt ? t.item.holdingPast(since, dayDate(holding.endedAt)) : t.item.holdingNow(since)
        const notes = [
          period,
          holding.origin === 'survey' ? t.item.survey : null,
          holding.kind === 'loan' && holding.dueOn ? t.item.loanUntil(dayDate(holding.dueOn)) : null,
          holding.returnCondition === 'ok' ? t.item.returnedOk : holding.returnCondition === 'damaged' ? t.item.returnedDamaged(holding.returnNote ?? '') : null,
        ]
        return (
          <div className="h" key={holding.id}>
            <div className="who">
              <Avatar name={holding.personName} />
              <div>
                <b>{holding.personName}</b>
                <span>{notes.filter(Boolean).join(' · ')}</span>
                <TermLine
                  delivery={terms.find((term) => term.kind === 'delivery' && term.holdingId === holding.id)}
                  receipt={terms.find((term) => term.kind === 'return' && term.holdingId === holding.id)}
                />
              </div>
            </div>
          </div>
        )
      })}
    </section>
  )
}

function Parts({ parts, onAdd, onChanged }: { parts: Part[]; onAdd: () => void; onChanged: () => void }) {
  const [asking, setAsking] = useState<number | null>(null)
  const total = parts.reduce((sum, part) => sum + (part.costCents ?? 0), 0)
  const remove = async (part: Part) => {
    if (asking !== part.id) return setAsking(part.id)
    await api.delete(`/api/inventory/${part.itemId}/parts/${part.id}`)
    setAsking(null)
    onChanged()
  }
  return (
    <section className="card parts">
      <div className="card-h">
        <h2>{t.item.parts}</h2>
        {parts.length > 0 && <span className="c">{t.item.partsCount(parts.length)}</span>}
        <button type="button" className="r btn sm" onClick={onAdd}>
          {t.item.addPart}
        </button>
      </div>
      {parts.length === 0 && <p className="empty-note">{t.item.noParts}</p>}
      {parts.map((part) => (
        <div className="part" key={part.id}>
          <div>
            <b>{t.partKind[part.kind]}</b>
            <div className="sw">
              {part.removed && <s>{part.removed}</s>}
              {part.removed && part.installed && ' → '}
              {part.installed}
            </div>
            <div className="meta">
              {[dayDate(part.doneOn), part.doneBy, part.warrantyUntil ? t.item.partWarranty(dayDate(part.warrantyUntil)) : null].filter(Boolean).join(' · ')}
              {' · '}
              <button type="button" className="linkish" onClick={() => void remove(part)}>
                {asking === part.id ? `${t.item.partRemove}?` : t.item.partRemove}
              </button>
            </div>
          </div>
          <div className="cost">
            {part.costCents === null ? t.common.dash : money(part.costCents)}
            <span>{part.costCents === 0 ? t.item.partCostCovered : part.oldPart ? t.item.oldPart[part.oldPart] : ''}</span>
          </div>
        </div>
      ))}
      {total > 0 && (
        <div className="parts-total">
          <span>{t.item.partsTotal}</span>
          <b>{money(total)}</b>
        </div>
      )}
    </section>
  )
}

type Dialog = 'hand-over' | 'to-stock' | 'state' | 'part' | null

export function Item() {
  const { id = '' } = useParams()
  const { data, error, reload } = useApi<InventoryDetail>(`/api/inventory/${encodeURIComponent(id)}`, 30_000)
  const [dialog, setDialog] = useState<Dialog>(null)

  if (!data) {
    return (
      <div className="page-item">
        <ErrorBar message={error && t.common.failed(error)} />
        {!error && <PageSkeleton />}
      </div>
    )
  }

  const { item, holderSince, holdings, history } = data
  const title = itemTitle(item)
  const subtitle = [t.itemKind[item.kind], item.tag ?? t.item.noTag, item.serial ? (item.kind === 'chip' ? t.inventory.iccid(item.serial) : t.inventory.serial(item.serial)) : null].filter(Boolean).join(' · ')

  return (
    <div className="page-item">
      <div className="crumb">
        <Link to="/inventory">{t.nav.inventory}</Link> / {item.tag ?? title}
      </div>
      <div className="ph">
        <div>
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </div>
        <div className="actions">
          <ItemStatePill state={item.state} tall />
          <button type="button" className="btn" onClick={() => setDialog('state')}>
            {t.item.changeState}
          </button>
          <Link className="btn" to={`/inventory/${item.id}/edit`}>
            {t.item.edit}
          </Link>
          {item.person && (
            <button type="button" className="btn" onClick={() => setDialog('to-stock')}>
              {t.item.giveBack}
            </button>
          )}
          <button type="button" className="btn primary" onClick={() => setDialog('hand-over')}>
            {item.person ? t.item.handOver : t.item.give}
          </button>
        </div>
      </div>

      <ErrorBar message={error && t.common.failed(error)} />

      <div className="grid">
        <div className="col">
          {item.kind === 'computer' && <ReplacementCard item={item} onChanged={reload} />}

          <section className="card">
            <div className="card-h">
              <h2>{t.item.holder}</h2>
              {item.person && (
                <Link className="r muted" to="/people" style={{ fontSize: 12 }}>
                  {t.item.seePerson}
                </Link>
              )}
            </div>
            {item.person ? (
              <div className="who holder">
                <Avatar name={item.person.name} large />
                <div>
                  <b>{item.person.name}</b>
                  <span>
                  {[item.person.area, holderSince ? t.item.since(shortDate(holderSince)) : null, item.holding?.kind === 'loan' && item.holding.dueOn ? t.item.loanUntil(dayDate(item.holding.dueOn)) : null, item.place]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                </div>
              </div>
            ) : (
              <p className="empty-note">{t.item.nobody}</p>
            )}
          </section>

          <LinkedDevice item={item} />

          {item.kind !== 'chip' && <Parts parts={data.parts ?? []} onAdd={() => setDialog('part')} onChanged={reload} />}

          <section className="card">
            <div className="card-h">
              <h2>{t.item.identity}</h2>
            </div>
            <Facts rows={identityRows(item)} />
          </section>
        </div>

        <div className="col">
          <SpecsCard item={item} />

          {item.kind !== 'chip' && <Purchase item={item} />}

          {holdings.length > 0 && <Holders holdings={holdings} terms={data.terms ?? []} />}

          <section className="card hist">
            <div className="card-h">
              <h2>{t.item.history}</h2>
              {item.device && (
                <Link className="r muted" to={`/log?device=${encodeURIComponent(item.device.id)}`} style={{ fontSize: 12 }}>
                  {t.item.seeLog}
                </Link>
              )}
            </div>
            {history.length === 0 && <p className="empty-note">{t.item.noHistory}</p>}
            {history.map((event) => (
              <div className="ev" key={event.id}>
                <span className="w">{when(event.at)}</span>
                <span className="x">{auditSentence(event)}</span>
              </div>
            ))}
          </section>
        </div>
      </div>
      {dialog === 'hand-over' && <HandOverModal item={item} onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog === 'to-stock' && <HandOverModal item={item} toStock onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog === 'state' && <StateModal item={item} onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog === 'part' && <PartModal item={item} onClose={() => setDialog(null)} onSaved={reload} />}
    </div>
  )
}
