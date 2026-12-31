import { useEffect, useRef, useState } from 'react'
import { type EquipmentDecisions, type EquipmentNeed, type EquipmentOutcome, type EquipmentReview, type EquipmentRow, api } from '../api.ts'
import { useSubmit } from '../components/modals.tsx'
import { ErrorBar } from '../components/ui.tsx'
import { dayDate, firstName } from '../format.ts'
import { t } from '../i18n.ts'
import type { Sheet } from '../sheet.ts'
import { PageSkeleton } from '../components/states.tsx'

type Filter = 'need' | 'people' | 'notebooks' | 'peripherals' | 'movements' | 'review' | 'changed' | 'personal'

const PAGE = 150
const EMPTY: EquipmentDecisions = { personal: 'skip', areas: {}, leaving: {}, returns: {}, links: {} }

export function isEquipmentControl(sheets: Sheet[]): boolean {
  const names = new Set(sheets.map((sheet) => sheet.name.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase()))
  return names.has('colaboradores') && names.has('notebooks')
}

function outcomeText(row: EquipmentRow): { tone: string; title: string; sub: string | null } {
  const text = t.equipment
  const outcome: EquipmentOutcome = row.outcome
  const since = (iso: string | null) => (iso ? dayDate(iso) : '')
  switch (outcome.code) {
    case 'person_new':
      return { tone: 'ok', title: outcome.left ? text.personLeft : text.personNew, sub: outcome.items ? text.personItems(outcome.items) : null }
    case 'person_existing':
      return { tone: 'ok', title: text.personExisting, sub: outcome.fills.length ? text.personFills(outcome.fills.map((field) => text.fields[field]).join(' e ')) : text.personSame }
    case 'notebook_new':
    case 'notebook_existing': {
      const title =
        outcome.code === 'notebook_existing'
          ? text.notebookExisting
          : outcome.holder
            ? text.notebookWith(firstName(outcome.holder), since(outcome.since))
            : text.notebookState(t.itemState[outcome.state as keyof typeof t.itemState].toLowerCase())
      const score = outcome.replacement ? text.score(outcome.replacement.score, t.bands[outcome.replacement.band]) : null
      const sheet = outcome.sheet.band ? text.sheetScore(outcome.sheet.score, t.bands[outcome.sheet.band]) : null
      const extra = [score, sheet, outcome.survey && outcome.holder ? text.survey : null, row.review ? t.item.review[row.review] : null].filter(Boolean).join(' · ')
      return { tone: 'ok', title, sub: extra || null }
    }
    case 'peripheral_new':
      return {
        tone: 'ok',
        title: outcome.holder ? text.peripheralWith(firstName(outcome.holder), since(outcome.since)) : text.peripheralReturned(since(outcome.returnedOn)),
        sub: outcome.survey ? text.survey : null,
      }
    case 'movement':
      return { tone: 'ok', title: text.effects[outcome.effect](outcome.item ?? ''), sub: null }
    case 'personal':
      return { tone: '', title: text.personal, sub: text.personalSub }
    case 'skipped':
      return { tone: '', title: text.skipped[outcome.reason], sub: null }
  }
}

function NeedActions({ need, onDecide }: { need: EquipmentNeed; onDecide: (decide: (current: EquipmentDecisions) => EquipmentDecisions) => void }) {
  const text = t.equipment
  if (need.code === 'area' || need.code === 'leaving') {
    const field = need.code === 'area' ? 'areas' : 'leaving'
    const set = (choice: 'keep' | 'sheet') => onDecide((current) => ({ ...current, [field]: { ...current[field], [need.key]: choice } }))
    const labels = need.code === 'area' ? [text.keepArea(need.panel), text.useArea(need.sheet)] : [text.keepActive, text.markLeft]
    return (
      <div className="act">
        <button type="button" className={`btn sm${need.choice === 'keep' ? ' primary' : ''}`} aria-pressed={need.choice === 'keep'} onClick={() => set('keep')}>
          {labels[0]}
        </button>
        <button type="button" className={`btn sm${need.choice === 'sheet' ? ' primary' : ''}`} aria-pressed={need.choice === 'sheet'} onClick={() => set('sheet')}>
          {labels[1]}
        </button>
      </div>
    )
  }
  if (need.code === 'link') {
    const set = (choice: 'link' | 'new') => onDecide((current) => ({ ...current, links: { ...current.links, [need.key]: choice } }))
    return (
      <div className="act">
        <button type="button" className={`btn sm${need.choice === 'link' ? ' primary' : ''}`} aria-pressed={need.choice === 'link'} onClick={() => set('link')}>
          {text.link}
        </button>
        <button type="button" className={`btn sm${need.choice === 'new' ? ' primary' : ''}`} aria-pressed={need.choice === 'new'} onClick={() => set('new')}>
          {text.notLink}
        </button>
      </div>
    )
  }
  return (
    <div className="act">
      <select
        className="input"
        value={need.choice ?? ''}
        aria-label={text.pickNotebook}
        onChange={(event) =>
          onDecide((current) => {
            const returns = { ...current.returns }
            if (event.target.value) returns[need.key] = Number(event.target.value)
            else delete returns[need.key]
            return { ...current, returns }
          })
        }
      >
        <option value="">{text.pickNotebook}</option>
        {need.candidates.map((candidate) => (
          <option key={candidate.line} value={candidate.line}>
            {[candidate.title, candidate.holder ? text.withHolder(candidate.holder) : null, text.line(candidate.line)].filter(Boolean).join(' · ')}
          </option>
        ))}
      </select>
    </div>
  )
}

function needText(need: EquipmentNeed): { title: string; sub: string } {
  const text = t.equipment
  if (need.code === 'area') return { title: text.areaConflict(need.panel), sub: text.areaConflictSub(need.sheet) }
  if (need.code === 'leaving') return { title: text.leavingConflict, sub: text.leavingConflictSub }
  if (need.code === 'link') return { title: text.linkSuggest(need.item.title), sub: text.linkSuggestSub }
  return { title: text.returnPick, sub: text.returnPickSub }
}

export function EquipmentStep({ fileName, sheets, onBack, onSaved }: { fileName: string; sheets: Sheet[]; onBack: () => void; onSaved: (importId: number) => void }) {
  const [decisions, setDecisions] = useState<EquipmentDecisions>(EMPTY)
  const [review, setReview] = useState<EquipmentReview | null>(null)
  const [filter, setFilter] = useState<Filter>('need')
  const [limit, setLimit] = useState(PAGE)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const saving = useSubmit()
  const asked = useRef(0)
  const body = { fileName, sheets: sheets.map((sheet) => ({ name: sheet.name, headers: sheet.headers, rows: sheet.rows })), decisions }

  useEffect(() => {
    const ask = ++asked.current
    setBusy(true)
    api
      .post<EquipmentReview>('/api/inventory/import/equipment/preview', body)
      .then((result) => {
        if (ask !== asked.current) return
        setReview(result)
        setError(null)
        if (result.totals.need === 0 && filter === 'need' && !result.rows.some((row) => row.need)) setFilter('people')
      })
      .catch((problem) => {
        if (ask === asked.current) setError(t.common.failed(problem instanceof Error ? problem.message : String(problem)))
      })
      .finally(() => {
        if (ask === asked.current) setBusy(false)
      })
  }, [decisions])

  if (!review) {
    return (
      <>
        <ErrorBar message={error} />
        {!error && <PageSkeleton />}
      </>
    )
  }

  const text = t.equipment
  const { totals, score } = review
  const changed = new Set(score.changed.map((entry) => entry.line))
  const matches = (row: EquipmentRow, option: Filter) => {
    if (option === 'need') return row.need !== null
    if (option === 'review') return row.review !== null
    if (option === 'changed') return row.sheet === 'notebooks' && changed.has(row.line)
    if (option === 'personal') return row.sheet === 'notebooks' && row.outcome.code === 'personal'
    return row.sheet === option
  }
  const options: Filter[] = ['need', 'people', 'notebooks', 'peripherals', 'movements', 'review', ...(filter === 'changed' || filter === 'personal' ? [filter] : [])]
  const rows = review.rows.filter((row) => matches(row, filter))
  const pick = (next: Filter) => {
    setFilter(next)
    setLimit(PAGE)
  }
  const save = () =>
    saving.run(async () => {
      const result = await api.post<{ importId: number }>('/api/inventory/import/equipment', body)
      onSaved(result.importId)
    })

  return (
    <>
      <ErrorBar message={error ?? saving.error} />
      <div className="kpis">
        <div className="tile">
          <div className="l">{text.tiles.people}</div>
          <div className="v">{totals.people.created}</div>
          <div className="s">{text.tiles.peopleSub(totals.people.left, totals.people.existing)}</div>
        </div>
        <div className="tile">
          <div className="l">{text.tiles.items}</div>
          <div className="v">{totals.items.notebooks + totals.items.peripherals}</div>
          <div className="s">{text.tiles.itemsSub(totals.items.notebooks, totals.items.peripherals, totals.items.existing)}</div>
        </div>
        <div className="tile">
          <div className="l">{text.tiles.holdings}</div>
          <div className="v">{totals.holdings.open + totals.holdings.closed}</div>
          <div className="s">{text.tiles.holdingsSub(totals.holdings.open, totals.holdings.closed)}</div>
        </div>
        <div className={`tile${totals.need ? ' need' : ''}`}>
          <div className="l">{text.tiles.need}</div>
          <div className="v">{totals.need}</div>
          <div className="s">{text.tiles.needSub}</div>
        </div>
      </div>
      <div className="compare stack">
        {score.compared > 0 && (
          <span>
            {text.scoreLine(score.same, score.compared)}{' '}
            {score.changed.length > 0 && (
              <button type="button" className="linkish" onClick={() => pick('changed')}>
                {text.scoreChanged(score.changed.length)}
              </button>
            )}
          </span>
        )}
        {(totals.personal > 0 || decisions.personal === 'include') && (
          <span>
            {decisions.personal === 'include' ? text.personalIn : text.personalOut(totals.personal)}{' '}
            {decisions.personal === 'skip' && (
              <button type="button" className="linkish" onClick={() => pick('personal')}>
                {text.seeWhich}
              </button>
            )}{' '}
            <button type="button" className="linkish" onClick={() => setDecisions((current) => ({ ...current, personal: current.personal === 'skip' ? 'include' : 'skip' }))}>
              {decisions.personal === 'skip' ? text.personalBring : text.personalLeave}
            </button>
          </span>
        )}
      </div>

      <div className="toolbar">
        <div className="seg" role="group">
          {options.map((option) => (
            <button key={option} type="button" className={filter === option ? 'on' : ''} aria-pressed={filter === option} onClick={() => pick(option)}>
              {text.filters[option]} <span className="n">{review.rows.filter((row) => matches(row, option)).length}</span>
            </button>
          ))}
        </div>
      </div>

      <div className={`card${busy ? ' busy' : ''}`} aria-busy={busy}>
        <div className="table-wrap">
          <table className="t review">
            <thead>
              <tr>
                {text.columns.map((column, index) => (
                  <th key={index}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={4} className="muted">
                    {text.nothing}
                  </td>
                </tr>
              )}
              {rows.slice(0, limit).map((row, index) => {
                const shown = row.need ? needText(row.need) : outcomeText(row)
                const tone = row.need ? (row.need.choice === null ? 'need' : 'ok') : 'tone' in shown ? shown.tone : ''
                return (
                  <tr key={`${row.sheet}-${row.line}-${index}`} className={row.need && row.need.choice === null ? 'need' : undefined}>
                    <td className="ln">{text.where(text.sheets[row.sheet], row.line)}</td>
                    <td>
                      <div className="it">
                        <div>
                          <b>{row.title}</b>
                          {row.detail && <span>{row.detail}</span>}
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className={`out ${tone}`}>
                        <i />
                        <div>
                          <b>{shown.title}</b>
                          {shown.sub && <span>{shown.sub}</span>}
                        </div>
                      </div>
                    </td>
                    <td>{row.need && <NeedActions need={row.need} onDecide={setDecisions} />}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
      {rows.length > limit && (
        <div className="more">
          <button type="button" className="btn" onClick={() => setLimit(limit + PAGE)}>
            {text.more(rows.length - limit)}
          </button>
        </div>
      )}

      <div className="foot">
        <span className="muted">{totals.need > 0 ? text.footNeed(totals.need) : text.foot}</span>
        <button type="button" className="btn" onClick={onBack}>
          {t.importer.back}
        </button>
        <button type="button" className="btn primary" disabled={busy || saving.busy} onClick={save}>
          {text.save}
        </button>
      </div>
    </>
  )
}
