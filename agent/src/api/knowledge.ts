import { tool } from 'ai'
import { z } from 'zod'
import type { Store } from '../store.ts'
import type { Inventory, InventoryItem, ItemKind } from './inventory.ts'
import type { Parts } from './parts.ts'
import { tagPrefix } from '../tags.ts'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const KIND_WORDS: Record<ItemKind, string> = {
  computer: 'computer',
  phone: 'phone',
  monitor: 'monitor',
  peripheral: 'peripheral',
  furniture: 'furniture',
  chip: 'SIM card',
  other: 'other item',
}

export type KnownItem = { id: number; kind: ItemKind; title: string; tag: string | null; device: string | null; since: string | null }

export type KnownOwner = { itemId: number; itemTitle: string; name: string; from: string; until: string | null; condition: 'ok' | 'damaged' | null }

export type KnownPart = {
  itemId: number
  itemTitle: string
  kind: string
  removed: string | null
  installed: string | null
  doneOn: string
  warrantyUntil: string | null
}

export type Knowledge = { personId: number; items: KnownItem[]; owners: KnownOwner[]; parts: KnownPart[] }

function titleOf(item: InventoryItem): string {
  if (item.kind === 'chip' && item.chip?.number) return `Chip ${item.chip.number}`
  return item.model ?? item.device?.name ?? KIND_WORDS[item.kind]
}

function month(iso: string): string {
  const [year, number] = iso.slice(0, 7).split('-').map(Number)
  return `${MONTHS[number - 1]} ${year}`
}

export async function knowledgeFor(store: Store, inventory: Inventory, parts: Parts, personId: number): Promise<Knowledge> {
  const { items } = await inventory.list()
  const mine = items.filter((item) => item.person?.id === personId && item.state !== 'disposed')
  const titles = new Map(mine.map((item) => [item.id, titleOf(item)]))
  const ids = mine.map((item) => item.id)
  const owners = ids.length
    ? (
        store
          .prepare(
            `SELECT item_id, person_name, started_at, ended_at, return_condition FROM inventory_holdings
             WHERE item_id IN (${ids.map(() => '?').join(', ')}) AND person_id IS NOT ? ORDER BY started_at DESC`,
          )
          .all(...ids, personId) as { item_id: number; person_name: string; started_at: string; ended_at: string | null; return_condition: 'ok' | 'damaged' | null }[]
      ).map((row) => ({
        itemId: row.item_id,
        itemTitle: titles.get(row.item_id)!,
        name: row.person_name,
        from: row.started_at,
        until: row.ended_at,
        condition: row.return_condition,
      }))
    : []
  return {
    personId,
    items: mine.map((item) => ({
      id: item.id,
      kind: item.kind,
      title: titles.get(item.id)!,
      tag: item.tag,
      device: item.device?.name ?? null,
      since: item.holding?.since ?? null,
    })),
    owners,
    parts: parts
      .forItems(ids)
      .map((part) => ({
        itemId: part.itemId,
        itemTitle: titles.get(part.itemId)!,
        kind: part.kind,
        removed: part.removed,
        installed: part.installed,
        doneOn: part.doneOn,
        warrantyUntil: part.warrantyUntil,
      })),
  }
}

function itemLine(item: KnownItem): string {
  const parts = [KIND_WORDS[item.kind], item.tag, item.device ? `support app device "${item.device}"` : null]
  return `- ${item.title} (${parts.filter(Boolean).join(', ')})`
}

function partLine(part: KnownPart): string {
  const swap = [part.removed, part.installed].filter(Boolean).join(' → ')
  return `- ${part.itemTitle}: ${part.kind}${swap ? ` ${swap}` : ''}, ${month(part.doneOn)}`
}

export function inventoryLookupTool(knowledge: Knowledge) {
  return tool({
    description:
      'Read what the IT inventory knows about one of the items this person has now: earlier holders and part swaps. ' +
      'Read only. It only knows the items of the person who asked.',
    inputSchema: z.object({ item: z.string().describe('the item name, asset tag (${tagPrefix()}-0108) or support app device name, as listed in the brief') }),
    execute: async ({ item }) => {
      const needle = item.trim().toLowerCase()
      const found = knowledge.items.filter((candidate) =>
        [candidate.title, candidate.tag ?? '', candidate.device ?? ''].some((text) => text.toLowerCase().includes(needle) && needle.length > 0),
      )
      if (found.length === 0) return `No item of this person matches "${item}". The items are: ${knowledge.items.map((candidate) => candidate.title).join(', ') || 'none'}.`
      return found
        .map((match) => {
          const owners = knowledge.owners.filter((owner) => owner.itemId === match.id)
          const swaps = knowledge.parts.filter((part) => part.itemId === match.id)
          return [
            itemLine(match),
            owners.length
              ? `Earlier holders (${owners.length}, names withheld, for diagnosis only): ${owners.map((owner) => `${month(owner.from)}–${owner.until ? month(owner.until) : 'now'}${owner.condition === 'damaged' ? ' returned damaged' : ''}`).join('; ')}`
              : 'No earlier holder.',
            swaps.length ? `Part swaps:\n${swaps.map(partLine).join('\n')}` : 'No part swap.',
          ].join('\n')
        })
        .join('\n\n')
    },
  })
}
