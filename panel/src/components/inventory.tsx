import { useState } from 'react'
import { type InventoryItem, type Me, type PartKind, type Person, type TermSettings, api, useApi } from '../api.ts'
import { centsFrom } from '../pages/ItemForm.tsx'
import { currencySymbol, firstName, localDay } from '../format.ts'
import { t } from '../i18n.ts'
import { WhoNote, useSubmit } from './modals.tsx'
import { Modal } from './ui.tsx'

const STATE_OPTIONS = ['in_repair', 'to_collect', 'lost', 'disposed'] as const
const PART_KINDS: PartKind[] = ['storage', 'memory', 'battery', 'keyboard', 'screen', 'charger', 'other']
const OLD_PARTS = ['kept', 'discarded', 'vendor'] as const

function today(): string {
  return localDay()
}

function itemName(item: InventoryItem): string {
  return item.tag ?? item.model ?? item.device?.name ?? t.itemKind[item.kind]
}

export function TermNotice({ settings, receiver, returner }: { settings: TermSettings; receiver: { id: number; name: string } | null; returner: { id: number; name: string } | null }) {
  const [open, setOpen] = useState(false)
  const reaches = (id: number) => settings.reachable.includes(id)
  const receipt = returner && reaches(returner.id) ? firstName(returner.name) : null
  if (receiver && !reaches(receiver.id)) return <p className="term-off">{t.handOver.termUnreachable(firstName(receiver.name))}</p>
  if (!receiver && !receipt) return null
  return (
    <div className="termbox">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
        <path d="M6 3.5h9l3.5 3.5v13.5H6z" />
        <path d="M9 11h6M9 14.5h6M9 18h3.5" />
      </svg>
      <div>
        <b>{receiver ? t.handOver.termTitle(firstName(receiver.name)) : t.handOver.termOnlyReceipt(receipt!)}</b>
        <span>
          {receiver && t.handOver.termLead(firstName(receiver.name))} {receiver && receipt && t.handOver.termReceipt(receipt)}{' '}
          {receiver && (
            <button type="button" className="linkish" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? t.handOver.termHide : t.handOver.termText}
            </button>
          )}
        </span>
        {open && <div className="term-text">{settings.body}</div>}
      </div>
    </div>
  )
}

export function HandOverModal({
  item,
  toStock,
  onClose,
  onSaved,
}: {
  item: InventoryItem
  toStock?: boolean
  onClose: () => void
  onSaved: () => void
}) {
  const people = useApi<Person[]>('/api/people')
  const terms = useApi<TermSettings>('/api/settings/terms')
  const [condition, setCondition] = useState<'ok' | 'damaged'>('ok')
  const [note, setNote] = useState('')
  const [kind, setKind] = useState<'delivery' | 'loan'>('delivery')
  const [personId, setPersonId] = useState('')
  const [dueOn, setDueOn] = useState('')
  const [place, setPlace] = useState(item.place ?? '')
  const { busy, error, run } = useSubmit()
  const holder = item.person
  const chosen = toStock ? null : personId ? Number(personId) : null
  const ready = (!holder || condition === 'ok' || note.trim()) && (kind === 'delivery' || (chosen !== null && dueOn)) && (toStock || chosen !== null || holder)
  const receiver = chosen === null ? null : ((people.data ?? []).find((person) => person.id === chosen) ?? null)
  const sendsTerm = Boolean(terms.data?.enabled && receiver && terms.data.reachable.includes(receiver.id))

  const save = () =>
    run(async () => {
      await api.post(`/api/inventory/${item.id}/hand-over`, {
        personId: chosen,
        kind: chosen === null ? 'delivery' : kind,
        dueOn: kind === 'loan' ? dueOn : null,
        place: place.trim() || null,
        returnCondition: holder ? condition : null,
        returnNote: holder && condition === 'damaged' ? note.trim() : null,
      })
      onSaved()
      onClose()
    })

  return (
    <Modal
      label={t.handOver.kind}
      title={toStock ? t.handOver.titleBack(itemName(item)) : t.handOver.title(itemName(item))}
      lead={holder ? t.handOver.lead(holder.name) : t.handOver.leadStock}
      onClose={onClose}
      footer={
        <>
          <WhoNote />
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || !ready} onClick={save}>
            {toStock ? t.handOver.saveBack : sendsTerm ? t.handOver.saveWithTerm : t.handOver.save}
          </button>
        </>
      }
    >
      {holder && (
        <div className="ret">
          <div className="field">
            <label>{t.handOver.returned(firstName(holder.name))}</label>
            <div className="seg" role="group">
              {(['ok', 'damaged'] as const).map((option) => (
                <button key={option} type="button" className={condition === option ? 'on' : ''} aria-pressed={condition === option} onClick={() => setCondition(option)}>
                  {option === 'ok' ? t.handOver.ok : t.handOver.damaged}
                </button>
              ))}
            </div>
          </div>
          {condition === 'damaged' && (
            <div className="field">
              <label htmlFor="damage-note">{t.handOver.damageNote}</label>
              <textarea id="damage-note" className="ta" value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} />
            </div>
          )}
        </div>
      )}
      {!toStock && (
        <>
          <div className="field">
            <div className="seg" role="group">
              {(['delivery', 'loan'] as const).map((option) => (
                <button key={option} type="button" className={kind === option ? 'on' : ''} aria-pressed={kind === option} onClick={() => setKind(option)}>
                  {option === 'delivery' ? t.handOver.delivery : t.handOver.loan}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <label htmlFor="hand-over-person">{t.handOver.to}</label>
            <select id="hand-over-person" className="input" value={personId} onChange={(event) => setPersonId(event.target.value)}>
              <option value="">{t.handOver.stock}</option>
              {(people.data ?? [])
                .filter((person) => person.id !== holder?.id)
                .map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.area ? `${person.name} · ${person.area}` : person.name}
                  </option>
                ))}
            </select>
          </div>
          {kind === 'loan' && (
            <div className="field">
              <label htmlFor="hand-over-due">{t.handOver.dueOn}</label>
              <input id="hand-over-due" className="input" type="date" value={dueOn} onChange={(event) => setDueOn(event.target.value)} />
            </div>
          )}
        </>
      )}
      <div className="field">
        <label htmlFor="hand-over-place">{t.handOver.place}</label>
        <input id="hand-over-place" className="input" value={place} maxLength={80} onChange={(event) => setPlace(event.target.value)} />
      </div>
      {terms.data?.enabled && <TermNotice settings={terms.data} receiver={receiver} returner={holder} />}
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function StateModal({ item, onClose, onSaved }: { item: InventoryItem; onClose: () => void; onSaved: () => void }) {
  const [state, setState] = useState<(typeof STATE_OPTIONS)[number]>(() => STATE_OPTIONS.find((key) => key !== item.state) ?? 'in_repair')
  const [note, setNote] = useState('')
  const { busy, error, run } = useSubmit()
  const needsNote = state === 'in_repair' || state === 'disposed'
  const option = t.stateChange.options[state]

  const save = () =>
    run(async () => {
      await api.put(`/api/inventory/${item.id}/state`, { state, note: note.trim() || null })
      onSaved()
      onClose()
    })

  return (
    <Modal
      label={t.stateChange.kind}
      title={t.stateChange.title(itemName(item))}
      lead={t.stateChange.lead}
      onClose={onClose}
      footer={
        <>
          <WhoNote />
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || (needsNote && !note.trim())} onClick={save}>
            {t.stateChange.save}
          </button>
        </>
      }
    >
      <div className="opts-list" role="radiogroup" aria-label={t.stateChange.kind}>
        {STATE_OPTIONS.map((key) => (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={state === key}
            className={`opt${state === key ? ' on' : ''}`}
            disabled={item.state === key}
            onClick={() => setState(key)}
          >
            <b>{t.stateChange.options[key].title}</b>
            <span>{t.stateChange.options[key].hint}</span>
          </button>
        ))}
      </div>
      <div className="field">
        <label htmlFor="state-note">{option.note}</label>
        <input id="state-note" className="input" value={note} maxLength={300} onChange={(event) => setNote(event.target.value)} />
        {needsNote && !note.trim() && <span className="hint">{t.stateChange.needsNote}</span>}
      </div>
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function PartModal({ item, onClose, onSaved }: { item: InventoryItem; onClose: () => void; onSaved: () => void }) {
  const me = useApi<Me>('/api/me')
  const [kind, setKind] = useState<PartKind>('memory')
  const [removed, setRemoved] = useState('')
  const [installed, setInstalled] = useState('')
  const [doneOn, setDoneOn] = useState(today)
  const [doneBy, setDoneBy] = useState<string | null>(null)
  const [cost, setCost] = useState('')
  const [warranty, setWarranty] = useState('')
  const [oldPart, setOldPart] = useState<(typeof OLD_PARTS)[number]>('kept')
  const { busy, error, run } = useSubmit()
  const by = doneBy ?? me.data?.name ?? ''
  const costCents = centsFrom(cost)
  const ready = (removed.trim() || installed.trim()) && doneOn && costCents !== undefined

  const save = () =>
    run(async () => {
      await api.post(`/api/inventory/${item.id}/parts`, {
        kind,
        removed: removed.trim() || null,
        installed: installed.trim() || null,
        doneOn,
        doneBy: by.trim() || null,
        costCents: costCents ?? null,
        warrantyUntil: warranty || null,
        oldPart: removed.trim() ? oldPart : null,
      })
      onSaved()
      onClose()
    })

  return (
    <Modal
      label={t.partForm.kind}
      title={t.partForm.title}
      lead={t.partForm.lead(itemName(item), item.person?.name ?? null)}
      onClose={onClose}
      footer={
        <>
          <WhoNote />
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || !ready} onClick={save}>
            {t.partForm.save}
          </button>
        </>
      }
    >
      <div className="field">
        <label>{t.partForm.part}</label>
        <div className="pick-chips" role="radiogroup" aria-label={t.partForm.part}>
          {PART_KINDS.map((option) => (
            <button key={option} type="button" role="radio" aria-checked={kind === option} className={kind === option ? 'on' : ''} onClick={() => setKind(option)}>
              {t.partKind[option]}
            </button>
          ))}
        </div>
      </div>
      <div className="swap">
        <div className="field">
          <label htmlFor="part-removed">{t.partForm.removed}</label>
          <input id="part-removed" className="input" value={removed} maxLength={120} onChange={(event) => setRemoved(event.target.value)} />
        </div>
        <span className="arrow" aria-hidden="true">
          →
        </span>
        <div className="field">
          <label htmlFor="part-installed">{t.partForm.installed}</label>
          <input id="part-installed" className="input" value={installed} maxLength={120} onChange={(event) => setInstalled(event.target.value)} />
        </div>
      </div>
      <div className="two">
        <div className="field">
          <label htmlFor="part-date">{t.partForm.doneOn}</label>
          <input id="part-date" className="input" type="date" value={doneOn} onChange={(event) => setDoneOn(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="part-by">{t.partForm.doneBy}</label>
          <input id="part-by" className="input" value={by} maxLength={120} onChange={(event) => setDoneBy(event.target.value)} />
          <span className="hint">{t.partForm.doneByHint}</span>
        </div>
      </div>
      <div className="two">
        <div className="field">
          <label htmlFor="part-cost">{t.partForm.cost}</label>
          <input id="part-cost" className="input" inputMode="decimal" placeholder={currencySymbol} value={cost} aria-invalid={costCents === undefined} onChange={(event) => setCost(event.target.value)} />
          <span className="hint">{t.partForm.costHint}</span>
        </div>
        <div className="field">
          <label htmlFor="part-warranty">{t.partForm.warranty}</label>
          <input id="part-warranty" className="input" type="date" value={warranty} onChange={(event) => setWarranty(event.target.value)} />
        </div>
      </div>
      {removed.trim() && (
        <div className="field">
          <label>{t.partForm.oldPart}</label>
          <div className="seg" role="group">
            {OLD_PARTS.map((option) => (
              <button key={option} type="button" className={oldPart === option ? 'on' : ''} aria-pressed={oldPart === option} onClick={() => setOldPart(option)}>
                {t.partForm.oldParts[option]}
              </button>
            ))}
          </div>
        </div>
      )}
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

