import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { type Band, type HoldingLog, type InventoryItem, type InventoryList, type ItemKind, type ItemState, type Person, api, useApi } from '../api.ts'
import { BANDS, BandPill, reasonsLine, specLine } from '../components/replacement.tsx'
import { Avatar, ErrorBar, ItemKindIcon, ItemStatePill } from '../components/ui.tsx'
import { dayDate, localDateTime, money, moneyShort, sortText } from '../format.ts'
import { EmptyState, NoMatchRow, Skeleton, SkeletonRows } from '../components/states.tsx'
import { t } from '../i18n.ts'
import { type XCell, saveBlob, workbook } from '../xlsx.ts'
import { devicePath } from './Devices.tsx'

const KINDS: ItemKind[] = ['computer', 'phone', 'monitor', 'peripheral', 'furniture', 'chip', 'other']
const STATES = Object.keys(t.itemState) as ItemState[]

type StateFilter = 'active' | 'all' | ItemState
type BandFilter = '' | Band | 'urgent'
type Focus = '' | 'collect' | 'review'

export function itemPath(id: number): string {
  return `/inventory/${id}`
}

export function itemTitle(item: InventoryItem): string {
  if (item.kind === 'chip' && !item.model && item.chip?.number) return t.inventory.chipTitle(item.chip.number.replace('-', '\u2011'))
  return item.model ?? item.device?.name ?? t.itemKind[item.kind]
}

function Tile({ label, value, sub, tone, onClick, loading }: { label: string; value: string; sub: string; tone?: 'warn' | 'crit'; onClick?: () => void; loading?: boolean }) {
  const body = (
    <>
      <div className="l">{label}</div>
      <div className="v">{loading ? <Skeleton width={48} height={28} /> : value}</div>
      <div className="s">{loading ? <Skeleton width="70%" height={10} /> : sub}</div>
    </>
  )
  const className = `tile${tone ? ` ${tone}` : ''}`
  return onClick ? (
    <button type="button" className={className} onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className={className}>{body}</div>
  )
}

const IN_USE = new Set<ItemState>(['in_use', 'on_loan'])

function inBand(item: InventoryItem, band: BandFilter): boolean {
  if (!band) return true
  if (!item.replacement || !IN_USE.has(item.state)) return false
  return band === 'urgent' ? item.replacement.band === 'critical' || item.replacement.band === 'high' : item.replacement.band === band
}

function ReplaceBar({ totals, band, onBand }: { totals: InventoryList['totals']; band: BandFilter; onBand: (band: Band) => void }) {
  const all = BANDS.reduce((sum, option) => sum + totals.replace[option], 0)
  if (all === 0) return null
  return (
    <section className="card replace-bar">
      <div className="top">
        <h2>{t.inventory.replaceTitle}</h2>
        <span>{t.inventory.replaceLead}</span>
        <details>
          <summary>{t.inventory.replaceHow}</summary>
          <ul>
            {t.inventory.replaceRules.map((rule) => (
              <li key={rule}>{rule}</li>
            ))}
          </ul>
        </details>
      </div>
      <div className="pbar" aria-hidden="true">
        {BANDS.map((option) => (totals.replace[option] ? <i key={option} className={option} style={{ width: `${(totals.replace[option] / all) * 100}%` }} /> : null))}
      </div>
      <div className="legend">
        {BANDS.map((option) => (
          <button key={option} type="button" className={`${option}${band === option ? ' on' : ''}`} aria-pressed={band === option} onClick={() => onBand(option)}>
            <i />
            {t.bands[option]} <b>{totals.replace[option]}</b>
          </button>
        ))}
      </div>
    </section>
  )
}

function stateLabel(state: ItemState): string {
  return t.itemState[state as keyof typeof t.itemState] ?? state
}

async function exportWorkbook(items: InventoryItem[]): Promise<void> {
  const [people, holdings] = await Promise.all([api.get<Person[]>('/api/people?all=1'), api.get<HoldingLog[]>('/api/inventory/holdings')])
  const byId = new Map(items.map((item) => [item.id, item]))
  const band = (item: { replacement: InventoryItem['replacement'] } | null) => (item?.replacement ? t.bands[item.replacement.band] : null)
  const day = (iso: string | null) => (iso ? localDateTime(iso) : null)
  const peopleRows: XCell[][] = [
    t.inventory.exportPeopleHeaders,
    ...people.map((person) => [
      person.name,
      person.email,
      person.area,
      person.role,
      person.status === 'left' ? t.people.leftPill : person.status === 'leaving' ? t.people.leavingPill : t.people.active,
      person.lastDay,
      person.notebook?.title ?? null,
      person.notebook?.specs?.memoryGb ?? null,
      person.notebook?.specs?.storageGb ?? null,
      person.notebook?.specs?.year ?? null,
      band(person.notebook),
      person.notebook?.replacement?.score ?? null,
      person.peripherals.join(', ') || null,
    ]),
  ]
  const itemRows: XCell[][] = [
    t.inventory.exportItemHeaders,
    ...items.map((item) => [
      t.itemKind[item.kind],
      item.tag,
      item.serial,
      itemTitle(item),
      item.specs?.maker ?? null,
      item.specs?.cpu ?? null,
      item.specs?.memoryGb ?? null,
      item.specs?.storageGb ?? null,
      item.specs?.os ?? null,
      item.specs?.year ?? null,
      stateLabel(item.state),
      item.person?.name ?? null,
      item.person?.area ?? null,
      band(item),
      item.replacement?.score ?? null,
      reasonsLine(item.replacement) || null,
      item.review ? t.item.review[item.review] : null,
      item.purchase.on,
      item.purchase.priceCents === null ? null : item.purchase.priceCents / 100,
      item.value ? item.value.todayCents / 100 : null,
    ]),
  ]
  const moves = holdings.flatMap((holding) => {
    const item = byId.get(holding.itemId)
    const title = item ? [item.tag, itemTitle(item)].filter(Boolean).join(' · ') : `#${holding.itemId}`
    const given: [string, XCell[]] = [holding.startedAt, [day(holding.startedAt), holding.kind === 'loan' ? t.inventory.moveLoan : t.inventory.moveGiven, holding.personName, title, holding.origin === 'survey' ? t.item.survey : null]]
    return holding.endedAt ? [given, [holding.endedAt, [day(holding.endedAt), t.inventory.moveReturned, holding.personName, title, null]] as [string, XCell[]]] : [given]
  })
  const movementRows: XCell[][] = [t.inventory.exportMoveHeaders, ...moves.sort((a, b) => b[0].localeCompare(a[0])).map(([, row]) => row)]
  saveBlob(
    t.inventory.exportFile(new Date().toISOString().slice(0, 10)),
    workbook([
      { name: t.nav.people, rows: peopleRows },
      { name: t.inventory.exportItems, rows: itemRows },
      { name: t.inventory.exportMoves, rows: movementRows },
    ]),
  )
}

function shortDay(date: string): string {
  return dayDate(date).split('/').slice(0, 2).join('/')
}

function Holder({ item }: { item: InventoryItem }) {
  if (item.person) {
    return (
      <div className="who">
        <Avatar name={item.person.name} />
        <div>
          <b>{item.person.name}</b>
          <span>
            {item.holding?.kind === 'loan' && item.holding.dueOn ? t.inventory.dueOn(shortDay(item.holding.dueOn)) : (item.place ?? item.person.area ?? '')}
            {item.termPending && <i className="tpend">{t.inventory.termPending}</i>}
          </span>
        </div>
      </div>
    )
  }
  return <span className="place">{item.place ?? <span className="muted">{t.common.nobody}</span>}</span>
}

export function Inventory() {
  const navigate = useNavigate()
  const { data, error } = useApi<InventoryList>('/api/inventory', 30_000)
  const [kind, setKind] = useState<'all' | ItemKind>('all')
  const [state, setState] = useState<StateFilter>('active')
  const [person, setPerson] = useState('')
  const [place, setPlace] = useState('')
  const [search, setSearch] = useState('')
  const [maker, setMaker] = useState('')
  const [memory, setMemory] = useState('')
  const [band, setBand] = useState<BandFilter>('')
  const [focus, setFocus] = useState<Focus>('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  const items = data?.items ?? []
  const totals = data?.totals
  const kinds = KINDS.filter((option) => items.some((item) => item.kind === option))
  const people = [...new Map(items.flatMap((item) => (item.person ? [[String(item.person.id), item.person.name] as const] : []))).entries()].sort((a, b) =>
    sortText(a[1], b[1]),
  )
  const places = [...new Set(items.flatMap((item) => (item.place ? [item.place] : [])))].sort(sortText)
  const computers = items.filter((item) => item.kind === 'computer')
  const makers = [...new Set(computers.flatMap((item) => (item.specs?.maker ? [item.specs.maker] : [])))].sort(sortText)
  const memories = [...new Set(computers.flatMap((item) => (item.specs?.memoryGb ? [item.specs.memoryGb] : [])))].sort((a, b) => a - b)
  const disposed = items.filter((item) => item.state === 'disposed').length
  const withApp = items.filter((item) => item.device && item.state !== 'disposed').length
  const onComputers = kind === 'computer'

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const compact = needle.replace(/[^a-z0-9]/g, '')
    const list = items.filter(
      (item) =>
        (kind === 'all' || item.kind === kind) &&
        (state === 'all' ? true : state === 'active' ? item.state !== 'disposed' : item.state === state) &&
        (!person || String(item.person?.id) === person) &&
        (!place || item.place === place) &&
        (!onComputers || !maker || item.specs?.maker === maker) &&
        (!onComputers || !memory || String(item.specs?.memoryGb) === memory) &&
        inBand(item, band) &&
        (focus !== 'collect' || (item.state !== 'disposed' && (item.state === 'to_collect' || item.person?.status === 'left'))) &&
        (focus !== 'review' || (item.kind === 'computer' && item.review !== null && item.state !== 'disposed')) &&
        (!needle ||
          [item.tag ?? '', item.model ?? '', item.device?.name ?? '', item.person?.name ?? '', item.specs?.cpu ?? ''].some((text) => text.toLowerCase().includes(needle)) ||
          (compact.length > 0 && [item.serial, item.chip?.number].some((text) => (text ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').includes(compact)))),
    )
    return onComputers ? [...list].sort((a, b) => (b.replacement && IN_USE.has(b.state) ? b.replacement.score : -1) - (a.replacement && IN_USE.has(a.state) ? a.replacement.score : -1)) : list
  }, [items, kind, state, person, place, maker, memory, band, focus, search, onComputers])

  const count = (option: 'all' | ItemKind) => items.filter((item) => item.state !== 'disposed' && (option === 'all' || item.kind === option)).length

  const pickKind = (option: 'all' | ItemKind) => {
    setKind(option)
    setFocus('')
    if (option !== 'computer') {
      setBand('')
      setMaker('')
      setMemory('')
    }
  }
  const showBand = (option: BandFilter) => {
    setKind('computer')
    setFocus('')
    setState('active')
    setBand(band === option ? '' : option)
  }
  const clearFilters = () => {
    setKind('all')
    setState('active')
    setPerson('')
    setPlace('')
    setSearch('')
    setMaker('')
    setMemory('')
    setBand('')
    setFocus('')
  }
  const showFocus = (option: Focus) => {
    setKind(option === 'review' ? 'computer' : 'all')
    setBand('')
    setState('active')
    setFocus(focus === option ? '' : option)
  }
  const download = async () => {
    setExporting(true)
    setExportError(null)
    try {
      await exportWorkbook(items)
    } catch (failure) {
      setExportError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="page-inventory">
      <div className="ph">
        <div>
          <h1>{t.inventory.title}</h1>
          <p>{t.inventory.lead}</p>
        </div>
        <div className="actions">
          <button type="button" className="btn" disabled={!data || exporting} onClick={download}>
            {t.inventory.export}
          </button>
          <Link className="btn" to="/inventory/import">
            {t.inventory.importSheet}
          </Link>
          <Link className="btn primary" to="/inventory/new">
            {t.inventory.add}
          </Link>
        </div>
      </div>

      <ErrorBar message={error ? t.common.failed(error) : exportError ? t.common.failed(exportError) : data && !data.fleetReachable ? t.common.unreachable : null} />

      <div className="kpis six">
        <Tile loading={!totals && !error} label={t.inventory.kpiItems} value={totals ? String(totals.items) : t.common.dash} sub={totals ? t.inventory.kpiItemsSub(withApp) : ''} />
        <Tile
          loading={!totals && !error}
          label={t.inventory.kpiValue}
          value={totals?.paidCents ? moneyShort(totals.todayCents) : t.common.dash}
          sub={totals ? (totals.missingPurchase ? t.inventory.kpiValueMissing(totals.missingPurchase) : totals.paidCents ? t.inventory.kpiValueSub(moneyShort(totals.paidCents)) : t.inventory.kpiValueNone) : ''}
        />
        <Tile
          loading={!totals && !error}
          label={t.inventory.kpiNotebooks}
          value={totals ? String(totals.notebooks.inUse) : t.common.dash}
          sub={totals ? t.inventory.kpiNotebooksSub(totals.notebooks.inStock, totals.notebooks.inRepair) : ''}
          onClick={() => pickKind('computer')}
        />
        <Tile
          loading={!totals && !error}
          label={t.inventory.kpiReplace}
          value={totals ? String(totals.replace.critical) : t.common.dash}
          sub={totals ? t.inventory.kpiReplaceSub(totals.replace.high) : ''}
          tone={totals?.replace.critical ? 'crit' : undefined}
          onClick={() => showBand('urgent')}
        />
        <Tile
          loading={!totals && !error}
          label={t.inventory.kpiCollect}
          value={totals ? String(totals.toCollect.people) : t.common.dash}
          sub={totals ? t.inventory.kpiCollectSub(totals.toCollect.items) : ''}
          tone={totals?.toCollect.people ? 'warn' : undefined}
          onClick={() => showFocus('collect')}
        />
        <Tile
          loading={!totals && !error}
          label={t.inventory.kpiReview}
          value={totals ? String(totals.review.flagged) : t.common.dash}
          sub={totals ? t.inventory.kpiReviewSub(totals.review.noTag) : ''}
          tone={totals?.review.flagged ? 'warn' : undefined}
          onClick={() => showFocus('review')}
        />
      </div>

      {totals && <ReplaceBar totals={totals} band={band} onBand={showBand} />}

      <div className="toolbar">
        <div className="seg" role="group">
          {(['all', ...kinds] as const).map((option) => (
            <button key={option} type="button" className={kind === option ? 'on' : ''} aria-pressed={kind === option} onClick={() => pickKind(option)}>
              {option === 'all' ? t.inventory.all : t.inventory.kinds[option]} <span className="n">{count(option)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="toolbar">
        <input
          className="input search"
          style={{ width: onComputers ? 250 : 300 }}
          placeholder={onComputers ? t.inventory.computerSearch : t.inventory.search}
          aria-label={onComputers ? t.inventory.computerSearch : t.inventory.search}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <select className="input filter" value={state} onChange={(event) => setState(event.target.value as StateFilter)} aria-label={t.inventory.columns[1]}>
          <option value="active">{t.inventory.stateActive}</option>
          <option value="all">{t.inventory.stateAll}</option>
          {STATES.map((option) => (
            <option key={option} value={option}>
              {t.inventory.stateLabel(t.itemState[option])}
            </option>
          ))}
        </select>
        {onComputers ? (
          <>
            {makers.length > 0 && (
              <select className="input filter" value={maker} onChange={(event) => setMaker(event.target.value)} aria-label={t.inventory.makerAny}>
                <option value="">{t.inventory.makerAny}</option>
                {makers.map((option) => (
                  <option key={option} value={option}>
                    {t.inventory.makerLabel(option)}
                  </option>
                ))}
              </select>
            )}
            {memories.length > 0 && (
              <select className="input filter" value={memory} onChange={(event) => setMemory(event.target.value)} aria-label={t.inventory.memoryAny}>
                <option value="">{t.inventory.memoryAny}</option>
                {memories.map((option) => (
                  <option key={option} value={String(option)}>
                    {t.inventory.memoryLabel(t.gb(option))}
                  </option>
                ))}
              </select>
            )}
            <select className="input filter" value={band} onChange={(event) => setBand(event.target.value as BandFilter)} aria-label={t.inventory.bandAny}>
              <option value="">{t.inventory.bandAny}</option>
              <option value="urgent">{t.inventory.bandUrgent}</option>
              {BANDS.map((option) => (
                <option key={option} value={option}>
                  {t.inventory.bandLabel(t.bands[option])}
                </option>
              ))}
            </select>
          </>
        ) : (
          <>
            <select className="input filter" value={person} onChange={(event) => setPerson(event.target.value)} aria-label={t.inventory.personAny}>
              <option value="">{t.inventory.personAny}</option>
              {people.map(([id, name]) => (
                <option key={id} value={id}>
                  {t.inventory.personLabel(name)}
                </option>
              ))}
            </select>
            {places.length > 0 && (
              <select className="input filter" value={place} onChange={(event) => setPlace(event.target.value)} aria-label={t.inventory.placeAny}>
                <option value="">{t.inventory.placeAny}</option>
                {places.map((option) => (
                  <option key={option} value={option}>
                    {t.inventory.placeLabel(option)}
                  </option>
                ))}
              </select>
            )}
          </>
        )}
      </div>

      <div className="card">
        {data && items.length === 0 ? (
          <EmptyState
            title={t.inventory.emptyTitle}
            hint={t.inventory.emptyHint}
            action={
              <>
                <Link className="btn" to="/inventory/import">
                  {t.inventory.importSheet}
                </Link>
                <Link className="btn primary" to="/inventory/new">
                  {t.inventory.add}
                </Link>
              </>
            }
          />
        ) : onComputers ? (
          <ComputerTable items={shown} loading={!data && !error} onOpen={(id) => navigate(itemPath(id))} onClear={clearFilters} />
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  {t.inventory.columns.map((column, index) => (
                    <th key={column} className={index === t.inventory.columns.length - 1 ? 'r' : undefined}>
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {!data && !error && <SkeletonRows columns={6} />}
                {data && shown.length === 0 && <NoMatchRow columns={6} title={t.inventory.noMatch} onClear={clearFilters} />}
                {shown.map((item) => (
                  <tr key={item.id} className="link" onClick={() => navigate(itemPath(item.id))}>
                    <td>
                      <div className="it">
                        <span className="ic">
                          <ItemKindIcon kind={item.kind} />
                        </span>
                        <div>
                          <b>
                            <Link to={itemPath(item.id)} onClick={(event) => event.stopPropagation()}>
                              {itemTitle(item)}
                            </Link>
                          </b>
                          <span>
                            <i className={item.tag ? 'no' : 'no none'}>{item.tag ?? t.inventory.noTag}</i>
                            {' · '}
                            {item.chip?.inItem
                              ? t.inventory.chipIn(item.chip.inItem.title)
                              : item.serial
                                ? t.inventory.serial(item.serial)
                                : item.kind === 'computer' && specLine(item.specs)
                                  ? specLine(item.specs)
                                  : item.source === 'app'
                                    ? t.inventory.fromApp
                                    : t.itemKind[item.kind]}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <ItemStatePill state={item.state} />
                    </td>
                    <td>
                      <Holder item={item} />
                    </td>
                    <td>{item.kind !== 'computer' ? <span className="nil">{t.common.dash}</span> : IN_USE.has(item.state) ? <BandPill replacement={item.replacement} /> : <span className="nil">{t.inventory.notInUse}</span>}</td>
                    <td>
                      {item.device ? (
                        <Link
                          className={`applink${item.device.online ? '' : ' off'}`}
                          to={devicePath(item.device.id)}
                          onClick={(event) => event.stopPropagation()}
                        >
                          <span className="d" />
                          {item.device.name}
                        </Link>
                      ) : (
                        <span className="nil">{t.inventory.noApp}</span>
                      )}
                    </td>
                    <td className="val">
                      {item.value ? money(item.value.todayCents) : item.missingPurchase ? <span className="nopay">{t.inventory.noPurchaseShort}</span> : <span className="nil">{t.common.dash}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {data && items.length > 0 && (
        <div className="list-foot">
          <span>{t.inventory.shown(shown.length, items.length)}</span>
          {onComputers ? <span>{t.inventory.computerFoot}</span> : state === 'active' && disposed > 0 && <span>{t.inventory.disposedHidden(disposed)}</span>}
        </div>
      )}
    </div>
  )
}

function ComputerTable({ items, loading, onOpen, onClear }: { items: InventoryItem[]; loading: boolean; onOpen: (id: number) => void; onClear: () => void }) {
  return (
    <div className="table-wrap">
      <table className="t">
        <thead>
          <tr>
            {t.inventory.computerColumns.map((column) => (
              <th key={column}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading && <SkeletonRows columns={5} />}
          {!loading && items.length === 0 && <NoMatchRow columns={5} title={t.inventory.noMatch} onClear={onClear} />}
          {items.map((item) => (
            <tr key={item.id} className="link" onClick={() => onOpen(item.id)}>
              <td>
                <div className="it">
                  <div>
                    <b>
                      <Link to={itemPath(item.id)} onClick={(event) => event.stopPropagation()}>
                        {itemTitle(item)}
                      </Link>
                      {item.review && <span className="rev">{t.inventory.reviewTag}</span>}
                    </b>
                    <span>
                      <i className={item.tag ? 'no' : 'no none'}>{item.tag ?? t.inventory.noTag}</i>
                      {item.specs?.os ? ` · ${item.specs.os}` : ''}
                    </span>
                  </div>
                </div>
              </td>
              <td>
                <div className="cfg">
                  {item.specs?.cpu ?? <span className="nil">{t.common.dash}</span>}
                  <span>{specLine(item.specs, false) || t.common.dash}</span>
                </div>
              </td>
              <td className="mono">{item.specs?.year ?? t.common.dash}</td>
              <td>
                {item.person ? <Holder item={item} /> : <ItemStatePill state={item.state} />}
              </td>
              <td>
                {IN_USE.has(item.state) ? (
                  <>
                    <BandPill replacement={item.replacement} />
                    {item.replacement && <span className="why">{reasonsLine(item.replacement)}</span>}
                  </>
                ) : (
                  <span className="nil">{t.inventory.notInUse}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
