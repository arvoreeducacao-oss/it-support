import type { GuardGate, Guards } from '../api/guard.ts'
import type { Audit } from '../audit.ts'
import type { DeviceKind } from '../mesh.ts'

export const RETRY_AFTER_REFUSAL_SECONDS = 10 * 60

export type WaitingAccess = {
  guards: Guards
  online: (deviceId: string) => Promise<boolean>
  audit: Audit
  holder: string
  email: string | null
  ownerEmail: (deviceId: string) => Promise<string | null>
  text: string
  reason: string
  notify: (deviceName: string, kind: DeviceKind) => Promise<void>
  now?: () => number
}

export function waitingAccessGate(access: WaitingAccess): GuardGate {
  const seconds = () => Math.floor((access.now ?? Date.now)() / 1000)
  const ready = async (id: string) => access.guards.openFor(id, access.holder) && (await access.online(id))
  return {
    covers: (id) => access.guards.has(id),
    open: async (device) => {
      if (await ready(device.id)) return true
      const email = access.email?.toLowerCase() ?? null
      const owner = (await access.ownerEmail(device.id))?.toLowerCase() ?? null
      if (email === null || owner !== email) {
        await access.audit.record({
          operator: email ?? access.holder,
          pc: device.name,
          deviceId: device.id,
          action: 'guard request refused',
          detail: email === null ? 'the Slack account that asked has no email' : 'the Slack account that asked is not the owner of this computer',
        })
        return `The Slack account that asked is not the owner of "${device.name}" in the IT panel, so support did not ask for access on it. Hand the request to the IT team.`
      }
      const latest = await access.guards.latestFor(device.id, access.holder)
      if (latest?.status === 'pending') {
        return `Still waiting for the person to allow support on the screen of "${device.name}". Call this tool again after they click Allow; the request ends by itself after 5 minutes.`
      }
      if (latest?.status === 'approved' && latest.until !== null && latest.until > seconds()) {
        return `The person allowed support on "${device.name}", but its support program is not online yet. Call this tool again in a minute; if it stays offline, hand the request to the IT team.`
      }
      if (latest && (latest.status === 'refused' || latest.status === 'expired') && seconds() - (latest.decidedAt ?? latest.createdAt) < RETRY_AFTER_REFUSAL_SECONDS) {
        return `Nobody allowed support on the screen of "${device.name}" in time (the person refused, did not click, or the computer was locked). Do not ask again right now: ask the person whether they are at the computer, or hand the request to the IT team.`
      }
      await access.guards.request(
        { node: device.id, kind: 'ai', asker: { type: 'self', channel: 'slack', email, text: access.text }, reason: access.reason, holder: access.holder },
        access.audit,
        email,
      )
      await access.notify(device.name, device.kind)
      return `Asked the person to allow support on the screen of "${device.name}"; they were told in the conversation. Call this tool again after they click Allow; the request ends by itself after 5 minutes.`
    },
  }
}
