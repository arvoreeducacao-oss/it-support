import { type DragEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { type ColumnGuess, type ImportDecision, type ImportField, type ImportProblem, type ImportReview, type Person, type ReviewRow, api, useApi } from '../api.ts'
import { useSubmit } from '../components/modals.tsx'
import { ErrorBar } from '../components/ui.tsx'
import { intlLocale, numberedTag } from '../config.ts'
import { currencySymbol, dayDate, money } from '../format.ts'
import { t } from '../i18n.ts'
import { type Sheet, SheetError, readSpreadsheet, saveFile, toCsv } from '../sheet.ts'
import { EquipmentStep, isEquipmentControl } from './EquipmentReview.tsx'
import { centsFrom } from './ItemForm.tsx'
import { itemPath } from './Inventory.tsx'
import { PageSkeleton } from '../components/states.tsx'

const FIELDS: ImportField[] = [
  'item',
  'kind',
  'model',
  'serial',
  'tag',
  'person',
  'state',
  'place',
  'purchasedOn',
  'price',
  'supplier',
  'invoice',
  'warranty',
  'costCenter',
  'note',
  'depreciation',
  'bookValue',
  'phoneNumber',
  'carrier',
  'skip',
]
const COMPARE_FIELDS = new Set<ImportField>(['depreciation', 'bookValue'])
const PAGE = 200

type Step = 'file' | 'columns' | 'review'
type Filter = 'all' | 'need' | 'link' | 'update' | 'new' | 'differ' | 'lines'
type Loaded = { fileName: string; sheets: Sheet[]; guesses: ColumnGuess[][]; mapping: (ImportField | null)[][] }
type Outcome = { tone: 'ok' | 'need' | 'bad' | ''; title: ReactNode; text: string; sub: string }

function failure(problem: unknown): string {
  return problem instanceof Error ? problem.message : String(problem)
}

function tagPreview(value: string): string | null {
  return numberedTag(value)
}

function shown(value: string | number | null, field: string): string {
  if (value === null) return t.common.dash
  if (field === 'price_cents' && typeof value === 'number') return money(value)
  if ((field === 'purchased_on' || field === 'warranty_until') && typeof value === 'string') return dayDate(value)
  return String(value)
}

function AppLink({ name }: { name: string }) {
  return (
    <span className="applink">
      <span className="d" />
      {name}
    </span>
  )
}

function problemTitle(problem: ImportProblem, row: ReviewRow): string {
  switch (problem.code) {
    case 'duplicate_tag':
      return t.importer.duplicateTag(row.tag ?? '', problem.lines.join(', '))
    case 'duplicate_serial':
      return t.importer.duplicateSerial(problem.lines.join(', '))
    case 'taken_tag':
      return t.importer.takenTag(row.tag ?? '')
    case 'other_serial':
      return t.importer.otherSerial(row.tag ?? '')
    case 'bad_value':
      return t.importer.badValue[problem.field](problem.text)
    case 'warranty_needs_date':
      return t.importer.warrantyNeedsDate(problem.text)
    case 'unknown_person':
      return t.importer.unknownPerson
    case 'left_person':
      return t.importer.leftPerson(problem.suggestion?.name ?? problem.text)
    case 'partial_person':
      return t.importer.partialPerson(problem.text, problem.suggestion?.name ?? '')
    case 'conflict':
      return t.importer.conflict
  }
}

function problemSub(problem: ImportProblem, row: ReviewRow): string {
  switch (problem.code) {
    case 'duplicate_tag':
      return t.importer.duplicateTagSub
    case 'duplicate_serial':
      return t.importer.duplicateSerialSub
    case 'taken_tag':
    case 'other_serial':
      return t.importer.takenSub([problem.item.tag, problem.item.title].filter(Boolean).join(' · '))
    case 'bad_value':
      return problem.field === 'price' ? t.importer.badPriceSub : t.importer.badValueSub
    case 'warranty_needs_date':
      return t.importer.badValueSub
    case 'unknown_person':
      return t.importer.unknownPersonSub
    case 'left_person':
      return t.importer.leftPersonSub
    case 'partial_person':
      return t.importer.partialPersonSub
    case 'conflict':
      return row.conflicts
        .map((conflict) =>
          t.importer.conflictPart(t.importer.changeFields[conflict.field]?.[0] ?? conflict.field, shown(conflict.panel, conflict.field), shown(conflict.sheet, conflict.field)),
        )
        .join(' · ')
  }
}

function outcomeOf(row: ReviewRow, decided: boolean): Outcome {
  const target = row.target
  const confirmWhy = () => {
    const parts = [t.importer.looksWhy]
    const partial = row.problems.find((problem) => problem.code === 'partial_person')
    if (row.personText && row.person && row.personText !== row.person.name && !partial) parts.unshift(t.importer.personGuess(row.personText, row.person.name))
    if (row.kind === 'phone') parts.push(t.importer.phoneNoImei)
    else if (!row.serial) parts.push(t.importer.noSerialToCheck)
    return parts.join(' ')
  }
  if (row.problems.length > 0) {
    const [first, ...rest] = row.problems
    const text = problemTitle(first, row)
    return { tone: 'bad', title: text, text, sub: [problemSub(first, row), ...rest.map((problem) => problemTitle(problem, row))].filter(Boolean).join(' · ') }
  }
  if (row.outcome === 'confirm' && target) {
    return {
      tone: 'need',
      title: (
        <>
          {t.importer.looksLike} <AppLink name={target.device ?? target.title} /> {t.importer.looksLikeEnd}
        </>
      ),
      text: `${t.importer.looksLike} ${target.device ?? target.title} ${t.importer.looksLikeEnd}`,
      sub: confirmWhy(),
    }
  }
  if (row.unchanged) return { tone: '', title: t.importer.same, text: t.importer.same, sub: `${target?.tag ?? target?.title ?? ''}: ${t.importer.sameSub}` }
  const label = (field: string) => t.importer.changeFields[field] ?? [field, t.common.dash]
  const changes =
    row.changes.length > 2
      ? [t.importer.fills(row.changes.map((change) => label(change.field)[0]))]
      : row.changes.map((change) => `${label(change.field)[0]}: ${label(change.field)[1]} → ${shown(change.after, change.field)}`)
  if (row.outcome === 'link' && target) {
    return {
      tone: 'ok',
      title: (
        <>
          {t.importer.linkTo} <AppLink name={target.device ?? target.title} />
        </>
      ),
      text: `${t.importer.linkTo} ${target.device ?? target.title}`,
      sub: [decided ? t.importer.linkChosen : t.importer.linkWhy, ...changes].join(' · '),
    }
  }
  if (row.outcome === 'update' && target) {
    const text = t.importer.completes(target.tag ?? target.title)
    return { tone: '', title: text, text, sub: changes.join(' · ') }
  }
  return { tone: '', title: t.importer.newItem, text: t.importer.newItem, sub: [row.state ? t.itemState[row.state].toLowerCase() : null, row.place].filter(Boolean).join(', ') }
}

function FileIcon({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M6 2.5h8.5L19 7v14.5H6z" />
      <path d="M14 2.5V7h5" />
      <path d="M9 12h7M9 15.5h7M9 19h4" />
    </svg>
  )
}

function Steps({ step }: { step: Step }) {
  const at = (['file', 'columns', 'review'] as Step[]).indexOf(step)
  return (
    <ol className="import-steps">
      {t.importer.steps.map((label, index) => (
        <li key={label} className={index === at ? 'on' : index < at ? 'done' : undefined} aria-current={index === at ? 'step' : undefined}>
          <i>{index + 1}</i>
          {label}
        </li>
      ))}
    </ol>
  )
}

function FileStep({ busy, error, onFile }: { busy: boolean; error: string | null; onFile: (file: File) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)

  const drop = (event: DragEvent) => {
    event.preventDefault()
    setOver(false)
    const file = event.dataTransfer.files[0]
    if (file) onFile(file)
  }

  return (
    <>
      <div
        className={`drop${over ? ' over' : ''}`}
        onDragOver={(event) => {
          event.preventDefault()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
      >
        <span className="ic">
          <FileIcon />
        </span>
        <b>{busy ? t.importer.reading : t.importer.drop}</b>
        <span>{t.importer.dropHint}</span>
        <div className="row">
          <button type="button" className="btn primary" disabled={busy} onClick={() => input.current?.click()}>
            {t.importer.pick}
          </button>
          <button type="button" className="btn" onClick={() => saveFile(t.importer.templateName, toCsv([t.importer.templateHeaders, t.importer.templateExample]))}>
            {t.importer.template}
          </button>
        </div>
        <input
          ref={input}
          type="file"
          hidden
          accept=".xlsx,.xlsm,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) onFile(file)
          }}
        />
      </div>
      <ErrorBar message={error} />
      <div className="cols">
        <section className="card">
          <div className="card-h">
            <h2>{t.importer.knowsTitle}</h2>
          </div>
          <div className="knows">
            {t.importer.knows.map(([label, example]) => (
              <div key={label}>
                {label}
                <span>{example}</span>
              </div>
            ))}
          </div>
        </section>
        <section className="card">
          <div className="card-h">
            <h2>{t.importer.rulesTitle}</h2>
          </div>
          <div className="rules">
            {t.importer.rules.map(([lead, rest]) => (
              <p key={lead}>
                <b>{lead}</b> {rest}
              </p>
            ))}
          </div>
        </section>
      </div>
    </>
  )
}

function FileCard({ loaded, onChange }: { loaded: Loaded; onChange: () => void }) {
  const rows = loaded.sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0)
  return (
    <div className="file">
      <span className="ic">
        <FileIcon size={18} />
      </span>
      <div>
        <b>{loaded.fileName}</b>
        <span>{t.importer.fileSummary(loaded.sheets.length, rows)}</span>
      </div>
      <button type="button" className="btn sm" onClick={onChange}>
        {t.importer.changeFile}
      </button>
    </div>
  )
}

function SheetTabs({ loaded, index, onPick }: { loaded: Loaded; index: number; onPick: (index: number) => void }) {
  if (loaded.sheets.length < 2) return null
  return (
    <div className="toolbar">
      <div className="seg" role="group">
        {loaded.sheets.map((sheet, at) => (
          <button key={sheet.name} type="button" className={at === index ? 'on' : ''} aria-pressed={at === index} onClick={() => onPick(at)}>
            {sheet.name} <span className="n">{sheet.rows.length}</span>
          </button>
        ))}
      </div>
      <span className="muted hint-r">{t.importer.sheetsHint}</span>
    </div>
  )
}

function exampleOf(value: string | number | null): string {
  if (typeof value === 'number' && !Number.isInteger(value)) return value.toLocaleString(intlLocale)
  return value === null ? '' : String(value)
}

function columnHint(field: ImportField | null, guess: ColumnGuess, example: string): { text: string; need?: boolean } | null {
  if (field === null) return { text: t.importer.unknown, need: true }
  if (field === 'tag' && tagPreview(example)) return { text: t.importer.tagHint(tagPreview(example)!) }
  if (field === 'warranty' && /^\d{1,3}\s*[a-z]*$/i.test(example.trim())) return { text: t.importer.warrantyHint }
  if (COMPARE_FIELDS.has(field)) return { text: t.importer.compareHint }
  if (guess.field !== field) return null
  if (guess.source === 'saved') return { text: t.importer.saved }
  if (guess.source === 'guessed') return { text: t.importer.guessed }
  return null
}

function ColumnsStep({
  loaded,
  index,
  onPick,
  onField,
  onBack,
  onNext,
}: {
  loaded: Loaded
  index: number
  onPick: (index: number) => void
  onField: (column: number, field: ImportField) => void
  onBack: () => void
  onNext: () => void
}) {
  const sheet = loaded.sheets[index]
  const mapping = loaded.mapping[index]
  const missing = mapping.filter((field) => field === null).length
  return (
    <>
      <FileCard loaded={loaded} onChange={onBack} />
      <SheetTabs loaded={loaded} index={index} onPick={onPick} />
      <div className="card">
        <div className="table-wrap">
          <table className="t map">
            <thead>
              <tr>
                {t.importer.columnHeads.map((head, at) => (
                  <th key={at}>{head}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sheet.headers.map((header, column) => {
                const example = exampleOf(sheet.rows.map((row) => row.cells[column]).find((value) => value !== null && String(value).trim() !== '') ?? null)
                const field = mapping[column]
                const hint = columnHint(field, loaded.guesses[index][column], example)
                return (
                  <tr key={`${column}-${header}`}>
                    <td className="src">{header}</td>
                    <td className="ex">{example || t.common.dash}</td>
                    <td className="arrow" aria-hidden="true">
                      →
                    </td>
                    <td>
                      <div className="to">
                        <select
                          className={`input${field === null ? ' need' : field === 'skip' || COMPARE_FIELDS.has(field) ? ' skip' : ''}`}
                          aria-label={header}
                          value={field ?? ''}
                          onChange={(event) => onField(column, event.target.value as ImportField)}
                        >
                          {field === null && (
                            <option value="" disabled>
                              {t.importer.choose}
                            </option>
                          )}
                          {FIELDS.map((option) => (
                            <option key={option} value={option}>
                              {t.importer.fields[option]}
                            </option>
                          ))}
                        </select>
                        {hint && <span className={`auto${hint.need ? ' need' : ''}`}>{hint.text}</span>}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
      <div className="foot">
        <span className="muted">{missing > 0 ? t.importer.needColumns(missing) : ''}</span>
        <button type="button" className="btn" onClick={onBack}>
          {t.importer.back}
        </button>
        <button type="button" className="btn primary" disabled={missing > 0} onClick={onNext}>
          {t.importer.goReview(sheet.rows.length)}
        </button>
      </div>
    </>
  )
}

function PersonPick({ people, onPick }: { people: Person[]; onPick: (personId: number | null) => void }) {
  return (
    <select className="input" aria-label={t.importer.pickPerson} value="" onChange={(event) => onPick(event.target.value === 'stock' ? null : Number(event.target.value))}>
      <option value="" disabled>
        {t.importer.pickPerson}
      </option>
      <option value="stock">{t.importer.stock}</option>
      {people.map((person) => (
        <option key={person.id} value={person.id}>
          {person.area ? `${person.name} · ${person.area}` : person.name}
        </option>
      ))}
    </select>
  )
}

function PriceFix({ onPrice }: { onPrice: (cents: number | null) => void }) {
  const [text, setText] = useState('')
  const cents = centsFrom(text)
  const save = () => {
    if (text.trim() && cents !== undefined && cents !== null) onPrice(cents)
  }
  return (
    <>
      <input
        className="input price"
        inputMode="decimal"
        placeholder={currencySymbol}
        aria-label={t.importer.fields.price}
        aria-invalid={cents === undefined}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Enter') save()
        }}
      />
      <button type="button" className="btn sm" onClick={() => onPrice(null)}>
        {t.importer.withoutPrice}
      </button>
    </>
  )
}

function RowActions({
  row,
  decided,
  people,
  onDecide,
  onUndo,
  onLines,
}: {
  row: ReviewRow
  decided: boolean
  people: Person[]
  onDecide: (decision: ImportDecision) => void
  onUndo: () => void
  onLines: (lines: number[]) => void
}) {
  if (row.ready) {
    return (
      <div className="act">
        <span className="done-mark">{t.importer.ready}</span>
        {decided && (
          <button type="button" className="linkish" onClick={onUndo}>
            {t.importer.undoChoice}
          </button>
        )}
      </div>
    )
  }
  const actions: ReactNode[] = []
  if (row.outcome === 'confirm' && row.target) {
    const target = row.target.id
    actions.push(
      <button key="link" type="button" className="btn sm" onClick={() => onDecide({ match: target })}>
        {t.importer.linkIt}
      </button>,
      <button key="other" type="button" className="btn sm" onClick={() => onDecide({ match: 'new' })}>
        {t.importer.other}
      </button>,
    )
  }
  let blankOffered = false
  for (const problem of row.problems) {
    if (problem.code === 'unknown_person' || problem.code === 'left_person' || problem.code === 'partial_person') {
      if (problem.code === 'partial_person' && problem.suggestion) {
        const suggestion = problem.suggestion.id
        actions.push(
          <button key="yes" type="button" className="btn sm" onClick={() => onDecide({ personId: suggestion })}>
            {t.importer.confirmPerson}
          </button>,
        )
      }
      actions.push(<PersonPick key="person" people={people} onPick={(personId) => onDecide({ personId })} />)
    } else if (problem.code === 'bad_value' && problem.field === 'price') {
      actions.push(<PriceFix key="price" onPrice={(priceCents) => onDecide({ priceCents })} />)
    } else if ((problem.code === 'bad_value' || problem.code === 'warranty_needs_date') && !blankOffered) {
      blankOffered = true
      actions.push(
        <button key="blank" type="button" className="btn sm" onClick={() => onDecide({ blank: true })}>
          {t.importer.withoutIt}
        </button>,
      )
    } else if (problem.code === 'conflict') {
      actions.push(
        <button key="keep" type="button" className="btn sm" onClick={() => onDecide({ keep: true })}>
          {t.importer.keepPanel}
        </button>,
      )
    } else if (problem.code === 'duplicate_tag' || problem.code === 'duplicate_serial') {
      const lines = [row.line, ...problem.lines]
      actions.push(
        <button key={problem.code} type="button" className="btn sm" onClick={() => onLines(lines)}>
          {t.importer.seeBoth}
        </button>,
      )
    } else if (problem.code === 'taken_tag' || problem.code === 'other_serial') {
      actions.push(
        <Link key={problem.code} className="btn sm" to={itemPath(problem.item.id)} target="_blank">
          {t.importer.openItem}
        </Link>,
      )
    }
  }
  return <div className="act">{actions}</div>
}

function ReviewStep({
  loaded,
  index,
  review,
  decisions,
  people,
  busy,
  saving,
  error,
  onDecide,
  onUndo,
  onBack,
  onSave,
}: {
  loaded: Loaded
  index: number
  review: ImportReview | null
  decisions: Record<string, ImportDecision>
  people: Person[]
  busy: boolean
  saving: boolean
  error: string | null
  onDecide: (line: number, decision: ImportDecision) => void
  onUndo: (line: number) => void
  onBack: () => void
  onSave: () => void
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const [lines, setLines] = useState<number[]>([])
  const [limit, setLimit] = useState(PAGE)
  const sheet = loaded.sheets[index]

  if (!review) {
    return (
      <>
        <ErrorBar message={error} />
        {!error && <PageSkeleton />}
      </>
    )
  }

  const { totals } = review
  const need = totals.confirm + totals.problem
  const ready = totals.new + totals.link + totals.update
  const differ = new Set(review.value?.differ ?? [])
  const matches = (row: ReviewRow, option: Filter) => {
    if (option === 'need') return !row.ready
    if (option === 'link') return row.ready && row.outcome === 'link'
    if (option === 'update') return row.ready && row.outcome === 'update' && !row.unchanged
    if (option === 'new') return row.ready && row.outcome === 'new'
    if (option === 'differ') return differ.has(row.line)
    if (option === 'lines') return lines.includes(row.line)
    return true
  }
  const rows = review.rows.filter((row) => matches(row, filter))
  if (filter === 'all') rows.sort((a, b) => Number(a.ready) - Number(b.ready) || a.line - b.line)
  const options: Filter[] = ['all', 'need', 'link', 'update', 'new', ...(filter === 'differ' || filter === 'lines' ? [filter] : [])]
  const filters = options.map((option) => [option, review.rows.filter((row) => matches(row, option)).length] as const)
  const pick = (next: Filter) => {
    setFilter(next)
    setLimit(PAGE)
  }

  const downloadPending = () => {
    const pending = review.rows.filter((row) => !row.ready)
    const byLine = new Map(sheet.rows.map((row) => [row.line, row.cells]))
    saveFile(
      t.importer.pendingName(loaded.fileName),
      toCsv([
        [...sheet.headers, t.importer.pendingColumn],
        ...pending.map((row) => {
          const outcome = outcomeOf(row, false)
          return [...(byLine.get(row.line) ?? []), [outcome.text, outcome.sub].filter(Boolean).join(': ')]
        }),
      ]),
    )
  }

  return (
    <>
      <div className="kpis">
        <div className="tile">
          <div className="l">{t.importer.tiles.new}</div>
          <div className="v">{totals.new}</div>
          <div className="s">{t.importer.tiles.newSub}</div>
        </div>
        <div className="tile">
          <div className="l">{t.importer.tiles.link}</div>
          <div className="v ok">{totals.link}</div>
          <div className="s">{t.importer.tiles.linkSub}</div>
        </div>
        <div className="tile">
          <div className="l">{t.importer.tiles.update}</div>
          <div className="v">{totals.update}</div>
          <div className="s">{t.importer.tiles.updateSub}</div>
        </div>
        <div className={`tile${need ? ' need' : ''}`}>
          <div className="l">{t.importer.tiles.need}</div>
          <div className="v">{need}</div>
          <div className="s">{t.importer.tiles.needSub(totals.confirm, totals.problem)}</div>
        </div>
      </div>
      {review.value && (
        <div className="compare">
          <span>{t.importer.value(money(review.value.sheetCents), money(review.value.panelCents))}</span>
          {review.value.differ.length > 0 && (
            <button type="button" className="linkish" onClick={() => pick('differ')}>
              {t.importer.valueDiffer(review.value.differ.length)}
            </button>
          )}
        </div>
      )}

      <div className="toolbar">
        <div className="seg" role="group">
          {filters.map(([option, count]) => (
            <button key={option} type="button" className={filter === option ? 'on' : ''} aria-pressed={filter === option} onClick={() => pick(option)}>
              {t.importer.filters[option]} <span className="n">{count}</span>
            </button>
          ))}
        </div>
      </div>

      <ErrorBar message={error} />

      <div className={`card${busy ? ' busy' : ''}`} aria-busy={busy}>
        <div className="table-wrap">
          <table className="t review">
            <thead>
              <tr>
                {t.importer.reviewHeads.map((head, at) => (
                  <th key={at}>{head}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, limit).map((row) => {
                const decided = Boolean(decisions[String(row.line)])
                const outcome = outcomeOf(row, decided)
                const personBad = row.problems.some((problem) => problem.code === 'unknown_person' || problem.code === 'left_person')
                const personAsked = row.problems.some((problem) => problem.code === 'partial_person')
                return (
                  <tr key={row.line} className={row.ready ? undefined : row.problems.length ? 'bad' : 'need'}>
                    <td className="ln">{row.line}</td>
                    <td>
                      <div className="it">
                        <div>
                          <b>{row.title ?? t.itemKind[row.kind]}</b>
                          <span>{[row.serial ?? t.importer.noSerial, row.tag ?? t.importer.noTag].join(' · ')}</span>
                        </div>
                      </div>
                    </td>
                    <td className={`pp${personBad ? ' bad' : ''}`}>
                      {(personAsked ? row.personText : row.person?.name) ??
                        row.personText ??
                        (row.state && row.state !== 'in_use' ? <span className="muted">{t.itemState[row.state].toLowerCase()}</span> : t.common.dash)}
                    </td>
                    <td>
                      <div className={`out ${outcome.tone}`}>
                        <i />
                        <div>
                          <b>{outcome.title}</b>
                          {outcome.sub && <span>{outcome.sub}</span>}
                        </div>
                      </div>
                    </td>
                    <td>
                      <RowActions
                        row={row}
                        decided={decided}
                        people={people}
                        onDecide={(decision) => onDecide(row.line, decision)}
                        onUndo={() => onUndo(row.line)}
                        onLines={(chosen) => {
                          setLines(chosen)
                          pick('lines')
                        }}
                      />
                    </td>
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
            {t.log.more}
          </button>
        </div>
      )}
      {review.skipped.length > 0 && <p className="muted skipped">{t.importer.skipped(review.skipped.length)}</p>}

      <div className="foot">
        <span className="muted">{need > 0 ? t.importer.footNeed(need) : t.importer.footReady}</span>
        <button type="button" className="btn" onClick={onBack}>
          {t.importer.back}
        </button>
        {need > 0 && (
          <button type="button" className="btn" onClick={downloadPending}>
            {t.importer.download(need)}
          </button>
        )}
        <button type="button" className="btn primary" disabled={busy || saving || ready === 0} onClick={onSave}>
          {t.importer.save(ready)}
        </button>
      </div>
    </>
  )
}

export function InventoryImport() {
  const navigate = useNavigate()
  const people = useApi<Person[]>('/api/people')
  const [step, setStep] = useState<Step>('file')
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [index, setIndex] = useState(0)
  const [decisions, setDecisions] = useState<Record<string, ImportDecision>>({})
  const [review, setReview] = useState<ImportReview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [equipment, setEquipment] = useState(false)
  const saving = useSubmit()
  const asked = useRef(0)

  const body = () => {
    const sheet = loaded!.sheets[index]
    return { fileName: loaded!.fileName, sheet: sheet.name, headers: sheet.headers, rows: sheet.rows, mapping: loaded!.mapping[index], decisions }
  }

  useEffect(() => {
    if (step !== 'review' || !loaded || equipment) return
    const ask = ++asked.current
    setBusy(true)
    api
      .post<ImportReview>('/api/inventory/import/preview', body())
      .then((result) => {
        if (ask !== asked.current) return
        setReview(result)
        setError(null)
      })
      .catch((problem) => {
        if (ask === asked.current) setError(t.common.failed(failure(problem)))
      })
      .finally(() => {
        if (ask === asked.current) setBusy(false)
      })
  }, [step, decisions, index, loaded, equipment])

  const open = async (file: File) => {
    setBusy(true)
    setError(null)
    try {
      const sheets = await readSpreadsheet(file)
      if (isEquipmentControl(sheets)) {
        setLoaded({ fileName: file.name, sheets, guesses: [], mapping: [] })
        setEquipment(true)
        setReview(null)
        setStep('review')
        return
      }
      setEquipment(false)
      const guesses = await Promise.all(
        sheets.map((sheet) => api.post<{ columns: ColumnGuess[] }>('/api/inventory/import/columns', { headers: sheet.headers }).then((result) => result.columns)),
      )
      setLoaded({ fileName: file.name, sheets, guesses, mapping: guesses.map((sheet) => sheet.map((guess) => guess.field)) })
      setIndex(0)
      setDecisions({})
      setReview(null)
      setStep('columns')
    } catch (problem) {
      setError(problem instanceof SheetError ? (t.importer.fileErrors[problem.message] ?? problem.message) : t.common.failed(failure(problem)))
    } finally {
      setBusy(false)
    }
  }

  const setField = (column: number, field: ImportField) =>
    setLoaded(
      (current) => current && { ...current, mapping: current.mapping.map((sheet, at) => (at === index ? sheet.map((value, col) => (col === column ? field : value)) : sheet)) },
    )

  const pickSheet = (next: number) => {
    setIndex(next)
    setDecisions({})
    setReview(null)
  }

  const decide = (line: number, decision: ImportDecision) => setDecisions((current) => ({ ...current, [line]: { ...current[line], ...decision } }))

  const undo = (line: number) =>
    setDecisions((current) => {
      const next = { ...current }
      delete next[line]
      return next
    })

  const save = () =>
    saving.run(async () => {
      const result = await api.post<{ importId: number }>('/api/inventory/import', body())
      navigate(`/inventory/imports/${result.importId}`)
    })

  const sheet = loaded?.sheets[index]
  const title = step === 'review' ? t.importer.reviewTitle : t.importer.title
  const lead =
    step === 'file'
      ? t.importer.leadFile
      : step === 'columns'
        ? t.importer.leadColumns
        : equipment
          ? t.equipment.lead
          : t.importer.reviewLead(review?.totals.rows ?? sheet?.rows.length ?? 0, sheet?.name ?? '')

  return (
    <div className={`page-import${step === 'review' ? '' : ' narrow'}`}>
      <div className="crumb">
        <Link to="/inventory">{t.nav.inventory}</Link> / {t.importer.crumb}
      </div>
      <div className="ph">
        <div>
          <h1>{title}</h1>
          <p>{lead}</p>
        </div>
      </div>
      <Steps step={step} />
      {step === 'file' && <FileStep busy={busy} error={error} onFile={open} />}
      {step === 'columns' && loaded && (
        <ColumnsStep
          loaded={loaded}
          index={index}
          onPick={pickSheet}
          onField={setField}
          onBack={() => setStep('file')}
          onNext={() => {
            setReview(null)
            setStep('review')
          }}
        />
      )}
      {step === 'review' && loaded && equipment && (
        <EquipmentStep
          fileName={loaded.fileName}
          sheets={loaded.sheets}
          onBack={() => {
            setEquipment(false)
            setLoaded(null)
            setStep('file')
          }}
          onSaved={(importId) => navigate(`/inventory/imports/${importId}`)}
        />
      )}
      {step === 'review' && loaded && !equipment && (
        <ReviewStep
          key={index}
          loaded={loaded}
          index={index}
          review={review}
          decisions={decisions}
          people={(people.data ?? []).filter((person) => person.status !== 'left')}
          busy={busy}
          saving={saving.busy}
          error={error ?? saving.error}
          onDecide={decide}
          onUndo={undo}
          onBack={() => {
            setError(null)
            setStep('columns')
          }}
          onSave={save}
        />
      )}
    </div>
  )
}
