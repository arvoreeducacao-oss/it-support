import { type Fleet, type PanelDevice, ownDevices, toMeshDevice } from './api/fleet.ts'
import { messages } from './i18n.ts'
import type { Store } from './store.ts'
import type { Context } from './tools.ts'

export const noDevice = (): string => messages().asker.noDevice

export function answerLanguage(): string {
  return `Answer in the person's language; if unclear, in ${messages().ai.language}.`
}

export type Asker = { slackId: string; name: string | null; devices: PanelDevice[] }

export async function askerFor(store: Store, fleet: Fleet, slackId: string): Promise<Asker> {
  const person = store.prepare("SELECT id, name FROM people WHERE slack_id = ? AND status != 'left'").get(slackId) as { id: number; name: string } | undefined
  if (!person) return { slackId, name: null, devices: [] }
  return { slackId, name: person.name, devices: ownDevices(await fleet.list(), person.id) }
}

const GUARDED = 'protected by the access guard: it stays offline until the person allows support on its screen, and the tools ask for that by themselves'

export function describeDevice(device: PanelDevice): string {
  const state = device.guarded ? GUARDED : device.online ? 'online' : 'offline'
  if (device.kind === 'pc') return `${device.name} (PC, ${state})`
  if (device.kind === 'mac') return `${device.name} (Mac, ${state}: diagnostics and commands run on it in zsh, as root)`
  if (device.kind === 'linux') return `${device.name} (Linux computer, ${state}: diagnostics and commands run on it in bash, or sh where it has no bash, as root)`
  if (device.managed) return `${device.name} (phone, ${state}, managed by the company: it can also be locked, restarted or have an app's data cleared)`
  return `${device.name} (phone, ${state}, regular app: you can read it, show a message and open an app's settings; never offer to lock it, restart it or clear an app's data)`
}

export function briefFor(asker: Asker): string {
  const list = asker.devices.map(describeDevice).join(', ')
  return [
    `The person asking is ${asker.name ?? 'a person from the company'}.`,
    `The only devices you may look at are the ones registered to this person: ${list}. Other devices do not exist for you, even if the person names one.`,
    'When the person says "my computer", "my internet" or does not name a device, use their device without asking which one.',
    answerLanguage(),
  ].join('\n')
}

export function scopedContext(base: Omit<Context, 'devices' | 'allowedDevices'>, devices: PanelDevice[]): Context {
  const allowed = new Set(devices.map((device) => device.id))
  const approve = base.approveCommand
  return {
    ...base,
    devices: async () => devices.map(toMeshDevice),
    allowedDevices: allowed,
    approveCommand: approve
      ? async (request) => {
          if (!allowed.has(request.deviceId)) {
            await base.audit.record({ operator: base.operator, pc: request.pc, deviceId: request.deviceId, action: 'command refused: outside the request', detail: request.command })
            throw new Error(`Refused: ${request.pc} is not a device of this request. Commands run only on the devices of this request.`)
          }
          return approve(request)
        }
      : undefined,
  }
}
