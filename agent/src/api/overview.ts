import { type AuditEvent, type AuditQuery, listAudit } from '../audit.ts'
import type { Store } from '../store.ts'
import { localDay, localTimeToIso } from '../zone.ts'
import type { Approvals, PendingApprovalView } from './approvals.ts'
import type { Fleet, PanelDevice } from './fleet.ts'
import { displayNameFor, initials, nameFromEmail } from './people.ts'

export type Me = { email: string; name: string; initials: string; admin: boolean }

export type NamedAuditEvent = AuditEvent & { actorName: string | null; approverName: string | null }

export type NeedsYou =
  | ({ type: 'approval' } & PendingApprovalView & { requestedByName: string | null })
  | { type: 'health'; device: PanelDevice }
  | { type: 'unrecognized'; device: PanelDevice }

export function me(store: Store, email: string, admin: boolean): Me {
  const name = displayNameFor(store, email)
  return { email, name, initials: initials(name), admin }
}

export function startOfToday(now = new Date()): string {
  return localTimeToIso(localDay(now))
}

export function nameResolver(store: Store): (who: string | null) => string | null {
  const byEmail = store.prepare('SELECT name FROM people WHERE email = ?')
  const bySlack = store.prepare('SELECT name FROM people WHERE slack_id = ?')
  return (who) => {
    if (!who) return null
    const slackId = /^<@([A-Z0-9]+)>$/.exec(who)?.[1] ?? (/^[UW][A-Z0-9]{6,}$/.test(who) ? who : null)
    if (slackId) return (bySlack.get(slackId) as { name: string } | undefined)?.name ?? null
    if (who.includes('@')) return (byEmail.get(who.toLowerCase()) as { name: string } | undefined)?.name ?? nameFromEmail(who)
    return null
  }
}

export function namedAudit(store: Store, query: AuditQuery): NamedAuditEvent[] {
  const resolve = nameResolver(store)
  return listAudit(store, query).map((event) => ({
    ...event,
    actorName: resolve(event.actor),
    approverName: resolve(event.approvedBy),
  }))
}

export async function overview(store: Store, fleet: Fleet, approvals: Approvals) {
  const resolve = nameResolver(store)
  const devices = await fleet.list().catch(() => null)
  const list = devices ?? []
  const needsYou: NeedsYou[] = [
    ...list.filter((device) => !device.recognized).map((device) => ({ type: 'unrecognized' as const, device })),
    ...approvals.pending().map((approval) => ({ type: 'approval' as const, ...approval, requestedByName: resolve(approval.requestedBy) })),
    ...list.filter((device) => device.recognized && device.health?.level === 'bad').map((device) => ({ type: 'health' as const, device })),
  ]
  return {
    fleetReachable: devices !== null,
    devices: {
      total: list.length,
      online: list.filter((device) => device.online).length,
      pcs: list.filter((device) => device.kind === 'pc').length,
      phones: list.filter((device) => device.kind === 'phone').length,
    },
    needsYou,
    today: namedAudit(store, { since: startOfToday(), limit: 8 }),
  }
}
