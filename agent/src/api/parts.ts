import { z } from 'zod'
import type { Audit } from '../audit.ts'
import type { Store } from '../store.ts'
import { HttpError } from './http.ts'
import { nameResolver } from './overview.ts'

export const PART_KINDS = ['storage', 'memory', 'battery', 'keyboard', 'screen', 'charger', 'other'] as const
export type PartKind = (typeof PART_KINDS)[number]

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => value || null)
    .nullable()
    .optional()
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')

export const partInput = z
  .object({
    kind: z.enum(PART_KINDS),
    removed: text(120),
    installed: text(120),
    doneOn: isoDate,
    doneBy: text(120),
    costCents: z.number().int().min(0).max(10_000_000).nullable().optional(),
    warrantyUntil: isoDate.nullable().optional(),
    oldPart: z.enum(['kept', 'discarded', 'vendor']).nullable().optional(),
  })
  .refine((input) => Boolean(input.removed || input.installed), 'say what came out or what went in')

export type PartInput = z.infer<typeof partInput>

export type Part = {
  id: number
  itemId: number
  kind: PartKind
  removed: string | null
  installed: string | null
  doneOn: string
  doneBy: string | null
  costCents: number | null
  warrantyUntil: string | null
  oldPart: 'kept' | 'discarded' | 'vendor' | null
  createdAt: string
  createdByName: string
}

type PartRow = {
  id: number
  item_id: number
  kind: PartKind
  removed: string | null
  installed: string | null
  done_on: string
  done_by: string | null
  cost_cents: number | null
  warranty_until: string | null
  old_part: Part['oldPart']
  created_at: string
  created_by: string
}

export function partLine(part: Pick<Part, 'kind' | 'removed' | 'installed'>): string {
  return [part.kind, [part.removed, part.installed].filter(Boolean).join(' → ')].filter(Boolean).join(' · ')
}

export class Parts {
  constructor(
    private readonly store: Store,
    private readonly audit: Audit,
  ) {}

  list(itemId: number): Part[] {
    return (this.store.prepare('SELECT * FROM inventory_parts WHERE item_id = ? ORDER BY done_on DESC, id DESC').all(itemId) as PartRow[]).map((row) => this.view(row))
  }

  forItems(itemIds: number[]): Part[] {
    if (itemIds.length === 0) return []
    const rows = this.store
      .prepare(`SELECT * FROM inventory_parts WHERE item_id IN (${itemIds.map(() => '?').join(', ')}) ORDER BY done_on DESC, id DESC`)
      .all(...itemIds) as PartRow[]
    return rows.map((row) => this.view(row))
  }

  async add(itemId: number, input: PartInput, by: string): Promise<Part> {
    const item = this.store.prepare('SELECT id, tag, model, device_id FROM inventory_items WHERE id = ?').get(itemId) as
      { id: number; tag: string | null; model: string | null; device_id: string | null } | undefined
    if (!item) throw new HttpError(404, 'item not found')
    const { lastInsertRowid } = this.store
      .prepare(
        `INSERT INTO inventory_parts (item_id, kind, removed, installed, done_on, done_by, cost_cents, warranty_until, old_part, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        itemId,
        input.kind,
        input.removed ?? null,
        input.installed ?? null,
        input.doneOn,
        input.doneBy ?? null,
        input.costCents ?? null,
        input.warrantyUntil ?? null,
        input.oldPart ?? null,
        new Date().toISOString(),
        by,
      )
    const part = this.get(Number(lastInsertRowid))
    await this.audit.record({
      operator: by,
      pc: item.tag ?? item.model ?? `item ${item.id}`,
      deviceId: item.device_id ?? undefined,
      itemId,
      action: 'inventory part swapped',
      detail: partLine(part),
    })
    return part
  }

  async remove(itemId: number, partId: number, by: string): Promise<void> {
    const part = this.get(partId)
    if (part.itemId !== itemId) throw new HttpError(404, 'part not found')
    this.store.prepare('DELETE FROM inventory_parts WHERE id = ?').run(partId)
    const item = this.store.prepare('SELECT tag, model, device_id FROM inventory_items WHERE id = ?').get(itemId) as {
      tag: string | null
      model: string | null
      device_id: string | null
    }
    await this.audit.record({
      operator: by,
      pc: item.tag ?? item.model ?? `item ${itemId}`,
      deviceId: item.device_id ?? undefined,
      itemId,
      action: 'inventory part removed',
      detail: partLine(part),
    })
  }

  private get(id: number): Part {
    const row = this.store.prepare('SELECT * FROM inventory_parts WHERE id = ?').get(id) as PartRow | undefined
    if (!row) throw new HttpError(404, 'part not found')
    return this.view(row)
  }

  private view(row: PartRow): Part {
    return {
      id: row.id,
      itemId: row.item_id,
      kind: row.kind,
      removed: row.removed,
      installed: row.installed,
      doneOn: row.done_on,
      doneBy: row.done_by,
      costCents: row.cost_cents,
      warrantyUntil: row.warranty_until,
      oldPart: row.old_part,
      createdAt: row.created_at,
      createdByName: nameResolver(this.store)(row.created_by) ?? row.created_by,
    }
  }
}
