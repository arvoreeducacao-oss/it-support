import type { Store } from '../store.ts'
import type { Terms, TermStatus } from '../terms.ts'
import { HttpError } from './http.ts'
import type { Inventory, InventoryItem, ItemKind } from './inventory.ts'
import { nameResolver } from './overview.ts'
import type { Parts } from './parts.ts'
import { type Person, findPerson } from './people.ts'

export type ItemRef = { id: number; kind: ItemKind; tag: string | null; title: string | null }

export type TimelineEvent =
  | { kind: 'received'; at: string; item: ItemRef; loan: boolean; dueOn: string | null; givenByName: string | null; term: TermStatus | null; previousHolder: string | null }
  | { kind: 'returned'; at: string; item: ItemRef; condition: 'ok' | 'damaged' | null; note: string | null }
  | { kind: 'part'; at: string; item: ItemRef; part: string; removed: string | null; installed: string | null }
  | { kind: 'joined'; at: string; area: string | null; byName: string | null }

export type PersonTimeline = {
  person: Person
  items: (InventoryItem & { term: TermStatus | null })[]
  totals: { received: number; returned: number }
  events: TimelineEvent[]
}

type HoldingRow = {
  id: number
  item_id: number
  person_id: number | null
  kind: 'delivery' | 'loan'
  started_at: string
  due_on: string | null
  ended_at: string | null
  return_condition: 'ok' | 'damaged' | null
  return_note: string | null
  given_by: string
  item_kind: ItemKind
  tag: string | null
  model: string | null
  display_name: string | null
}

export function holdingsOf(store: Store, personId: number): HoldingRow[] {
  return store
    .prepare(
      `SELECT h.*, i.kind AS item_kind, i.tag, i.model, p.display_name
       FROM inventory_holdings h JOIN inventory_items i ON i.id = h.item_id LEFT JOIN device_profiles p ON p.node_id = i.device_id
       WHERE h.person_id = ? ORDER BY h.started_at`,
    )
    .all(personId) as HoldingRow[]
}

function itemRef(row: HoldingRow, listed: InventoryItem | undefined): ItemRef {
  const chip = listed?.chip?.number ? `Chip ${listed.chip.number}` : null
  return { id: row.item_id, kind: row.item_kind, tag: row.tag, title: row.model ?? listed?.model ?? chip ?? listed?.device?.name ?? row.display_name }
}

function sortKey(at: string): string {
  return at.length === 10 ? `${at}T12:00:00.000Z` : at
}

export async function personTimeline(store: Store, inventory: Inventory, terms: Terms, parts: Parts, personId: number): Promise<PersonTimeline> {
  const person = findPerson(store, personId)
  if (!person) throw new HttpError(404, 'person not found')
  const resolve = nameResolver(store)
  const { items } = await inventory.list()
  const listed = new Map(items.map((item) => [item.id, item]))
  const mine = items
    .filter((item) => item.person?.id === personId && item.state !== 'disposed')
    .map((item) => ({ ...item, term: terms.forItem(item.id).find((term) => term.kind === 'delivery' && term.personId === personId)?.status ?? null }))
  const holdings = holdingsOf(store, personId)
  const termByHolding = new Map(
    holdings.flatMap((holding) => {
      const term = terms.forItem(holding.item_id).find((candidate) => candidate.kind === 'delivery' && candidate.holdingId === holding.id)
      return term ? [[holding.id, term.status] as const] : []
    }),
  )
  const previousHolder = (holding: HoldingRow) =>
    (
      store
        .prepare('SELECT person_name FROM inventory_holdings WHERE item_id = ? AND id != ? AND started_at <= ? AND person_id IS NOT ? ORDER BY started_at DESC LIMIT 1')
        .get(holding.item_id, holding.id, holding.started_at, personId) as { person_name: string } | undefined
    )?.person_name ?? null
  const today = new Date().toISOString().slice(0, 10)
  const events: TimelineEvent[] = []
  for (const holding of holdings) {
    const item = itemRef(holding, listed.get(holding.item_id))
    events.push({
      kind: 'received',
      at: holding.started_at,
      item,
      loan: holding.kind === 'loan',
      dueOn: holding.due_on,
      givenByName: resolve(holding.given_by),
      term: termByHolding.get(holding.id) ?? null,
      previousHolder: previousHolder(holding),
    })
    if (holding.ended_at) events.push({ kind: 'returned', at: holding.ended_at, item, condition: holding.return_condition, note: holding.return_note })
    const until = holding.ended_at?.slice(0, 10) ?? today
    for (const part of parts.list(holding.item_id)) {
      if (part.doneOn < holding.started_at.slice(0, 10) || part.doneOn > until) continue
      events.push({ kind: 'part', at: part.doneOn, item, part: part.kind, removed: part.removed, installed: part.installed })
    }
  }
  const created = store.prepare('SELECT created_at, created_by FROM people WHERE id = ?').get(personId) as { created_at: string; created_by: string }
  events.push({ kind: 'joined', at: person.joinedOn ?? created.created_at, area: person.area, byName: resolve(created.created_by) })
  events.sort((a, b) => sortKey(b.at).localeCompare(sortKey(a.at)))
  return { person, items: mine, totals: { received: holdings.length, returned: holdings.filter((holding) => holding.ended_at).length }, events }
}
