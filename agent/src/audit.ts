import type { Store } from './store.ts'

export type AuditEntry = {
  operator: string
  pc: string
  action: string
  detail?: string
  approvedBy?: string
  deviceId?: string
  itemId?: number
}

export type AuditEvent = {
  id: number
  at: string
  source: string
  actor: string
  deviceId: string | null
  deviceName: string
  action: string
  detail: string | null
  approvedBy: string | null
}

export class Audit {
  constructor(
    private readonly store: Store,
    private readonly source: string,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    this.store
      .prepare(
        'INSERT INTO audit_events (at, source, actor, device_id, device_name, action, detail, approved_by, item_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        new Date().toISOString(),
        this.source,
        entry.operator,
        entry.deviceId ?? null,
        entry.pc,
        entry.action,
        entry.detail ?? null,
        entry.approvedBy ?? null,
        entry.itemId ?? null,
      )
  }
}

type AuditRow = {
  id: number
  at: string
  source: string
  actor: string
  device_id: string | null
  device_name: string
  action: string
  detail: string | null
  approved_by: string | null
}

export type AuditQuery = { deviceId?: string; deviceName?: string; itemId?: number; since?: string; before?: number; limit?: number }

export function listAudit(store: Store, query: AuditQuery = {}): AuditEvent[] {
  const where: string[] = []
  const params: (string | number)[] = []
  if (query.deviceId) {
    where.push('(device_id = ? OR (device_id IS NULL AND device_name = ?))')
    params.push(query.deviceId, query.deviceName ?? '')
  }
  if (query.itemId) {
    where.push('item_id = ?')
    params.push(query.itemId)
  }
  if (query.since) {
    where.push('at >= ?')
    params.push(query.since)
  }
  if (query.before) {
    where.push('id < ?')
    params.push(query.before)
  }
  const sql = `SELECT * FROM audit_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`
  params.push(Math.min(Math.max(query.limit ?? 50, 1), 200))
  return (store.prepare(sql).all(...params) as AuditRow[]).map((row) => ({
    id: row.id,
    at: row.at,
    source: row.source,
    actor: row.actor,
    deviceId: row.device_id,
    deviceName: row.device_name,
    action: row.action,
    detail: row.detail,
    approvedBy: row.approved_by,
  }))
}
