import { z } from 'zod'
import { respond } from '../agent.ts'
import { scopedContext } from '../asker.ts'
import type { Audit } from '../audit.ts'
import { DIAGNOSTICS } from '../diagnostics.ts'
import { messages } from '../i18n.ts'
import type { Device } from '../mesh.ts'
import { PHONE_ACTIONS, PHONE_DIAGNOSTICS, actionCommand, diagnosticCommand, findPhoneAction, noticeCommand } from '../phones.ts'
import { clamp } from '../tools.ts'
import type { Approvals } from './approvals.ts'
import type { Fleet } from './fleet.ts'
import { HttpError } from './http.ts'
import type { Job, Jobs } from './jobs.ts'
import type { SignedGrant } from './passkeys.ts'

const PC_DIAGNOSTICS = ['internet', 'disk', 'memory', 'network', 'updates']

const PHONE_READINGS = new Set(['device', 'battery', 'storage', 'network'])

export const PC_FACTS_SCRIPT = [
  '$cs = Get-CimInstance Win32_ComputerSystem',
  '$os = Get-CimInstance Win32_OperatingSystem',
  '$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID=\'C:\'"',
  '$bios = Get-CimInstance Win32_BIOS',
  '[pscustomobject]@{',
  '  manufacturer = $cs.Manufacturer',
  '  model = $cs.Model',
  '  serial = $bios.SerialNumber',
  '  os = $os.Caption',
  '  osVersion = $os.Version',
  '  memoryTotalGB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)',
  '  memoryFreeGB = [math]::Round($os.FreePhysicalMemory / 1MB, 1)',
  '  diskTotalGB = [math]::Round($disk.Size / 1GB, 1)',
  '  diskFreeGB = [math]::Round($disk.FreeSpace / 1GB, 1)',
  '  uptimeHours = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)',
  '} | ConvertTo-Json -Compress',
].join('\n')

export const noticeInput = z.object({
  title: z.string().trim().min(1).max(60),
  message: z.string().trim().min(1).max(300),
})

export const phoneActionInput = z.object({
  action: z.enum(PHONE_ACTIONS.map((action) => action.key) as [string, ...string[]]),
  app: z.string().trim().max(200).optional(),
  confirmed: z.literal(true),
})

export const askInput = z.object({ problem: z.string().trim().min(3).max(2_000) })

export const appsInput = z.object({ filter: z.string().trim().max(40).optional() })

export function parseJsonOutput(output: string): Record<string, unknown> | null {
  const start = output.indexOf('{')
  const end = output.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
}

export function diskFromFacts(facts: Record<string, unknown>): Record<string, unknown> | null {
  const total = Number(facts.diskTotalGB)
  const free = Number(facts.diskFreeGB)
  if (!(total > 0) || !Number.isFinite(free)) return null
  return { drive: 'C:', totalGB: total, freeGB: free, usedPercent: Math.round(((total - free) / total) * 1000) / 10 }
}

export class DeviceActions {
  constructor(
    private readonly fleet: Fleet,
    private readonly jobs: Jobs,
    private readonly audit: Audit,
    private readonly answer: typeof respond = respond,
    private readonly approvals: Approvals | null = null,
  ) {}

  async diagnose(deviceId: string, operator: string, grant: SignedGrant | null = null): Promise<Job> {
    const device = await this.online(deviceId)
    const name = await this.nameOf(device)
    return this.jobs.start('diagnose', device.id, operator, async (control) => {
      if (device.kind === 'pc') {
        const facts = control.step('facts', 'PC summary')
        await this.audit.record({ operator, pc: name, deviceId: device.id, action: 'diagnostic: facts' })
        const output = await this.fleet.mesh.runPowershell(device.id, PC_FACTS_SCRIPT, { grant })
        const parsed = parseJsonOutput(output)
        if (parsed) {
          this.fleet.saveReading(device.id, 'facts', parsed)
          const disk = diskFromFacts(parsed)
          if (disk) this.fleet.saveReading(device.id, 'disk', disk)
        }
        control.finish(facts, clamp(output).trim(), !parsed)
        for (const diagnostic of DIAGNOSTICS.filter((candidate) => PC_DIAGNOSTICS.includes(candidate.key))) {
          const step = control.step(diagnostic.key, diagnostic.title)
          await this.audit.record({ operator, pc: name, deviceId: device.id, action: `diagnostic: ${diagnostic.key}` })
          const result = await this.fleet.mesh.runPowershell(device.id, diagnostic.script, { grant }).catch((error: Error) => error)
          if (result instanceof Error) control.finish(step, result.message, true)
          else control.finish(step, clamp(result).trim() || '(no output)')
        }
        return null
      }
      for (const diagnostic of PHONE_DIAGNOSTICS) {
        const step = control.step(diagnostic.key, diagnostic.title)
        await this.audit.record({ operator, pc: name, deviceId: device.id, action: `phone diagnostic: ${diagnostic.key}` })
        const result = await this.fleet.mesh.runOnPhone(device.id, diagnosticCommand(diagnostic), { grant }).catch((error: Error) => error)
        if (result instanceof Error) {
          control.finish(step, result.message, true)
          continue
        }
        const parsed = parseJsonOutput(result)
        if (parsed && PHONE_READINGS.has(diagnostic.key)) this.fleet.saveReading(device.id, diagnostic.key, parsed)
        control.finish(step, clamp(result).trim() || '(no output)')
      }
      return null
    })
  }

  async notice(deviceId: string, operator: string, title: string, message: string, grant: SignedGrant | null = null): Promise<void> {
    const device = await this.online(deviceId)
    const name = await this.nameOf(device)
    await this.audit.record({
      operator,
      pc: name,
      deviceId: device.id,
      action: device.kind === 'phone' ? 'phone notice' : 'screen notice',
      detail: message,
    })
    if (device.kind !== 'phone') {
      await this.fleet.mesh.notifyOnScreen(device.id, title, message, grant)
      return
    }
    const answer = await this.fleet.mesh.runOnPhone(device.id, noticeCommand(title, message), { grant })
    if (answer.trim().toLowerCase() !== 'ok') throw new HttpError(502, `the phone answered: ${answer.trim()}`)
  }

  async apps(deviceId: string, operator: string, filter: string | undefined, grant: SignedGrant | null = null): Promise<{ output: string }> {
    const device = await this.online(deviceId, 'phone')
    const name = await this.nameOf(device)
    const diagnostic = PHONE_DIAGNOSTICS.find((candidate) => candidate.key === 'apps')!
    let command: string
    try {
      command = diagnosticCommand(diagnostic, filter || undefined)
    } catch (error) {
      throw new HttpError(400, (error as Error).message)
    }
    await this.audit.record({ operator, pc: name, deviceId: device.id, action: 'phone diagnostic: apps', detail: filter })
    return { output: clamp(await this.fleet.mesh.runOnPhone(device.id, command, { timeoutMs: 25_000, grant })) }
  }

  async phoneAction(deviceId: string, operator: string, actionKey: string, app: string | undefined, grant: SignedGrant | null = null): Promise<Job> {
    const device = await this.online(deviceId, 'phone')
    const name = await this.nameOf(device)
    const action = findPhoneAction(actionKey)
    if (!action) throw new HttpError(400, 'unknown action')
    let command: string
    try {
      command = actionCommand(action, app)
    } catch (error) {
      throw new HttpError(400, (error as Error).message)
    }
    return this.jobs.start('phone-action', device.id, operator, async (control) => {
      if (action.needsDeviceOwner) {
        const check = control.step('device', 'Support mode')
        const facts = parseJsonOutput(await this.fleet.mesh.runOnPhone(device.id, 'support-device', { grant }))
        if (facts) this.fleet.saveReading(device.id, 'device', facts)
        if (facts?.supportMode !== 'device owner') {
          control.finish(check, 'regular app', true)
          throw new Error('not managed by the company')
        }
        control.finish(check, 'device owner')
      }
      const step = control.step(action.key, action.title)
      await this.audit.record({
        operator,
        pc: name,
        deviceId: device.id,
        action: 'phone action approved',
        detail: command,
        approvedBy: operator,
      })
      const output = await this.fleet.mesh.runOnPhone(device.id, command, { grant })
      control.finish(step, clamp(output).trim() || '(no output)')
      return action.afterwards ?? null
    })
  }

  async ask(deviceId: string, operator: string, problem: string, grant: SignedGrant | null = null): Promise<Job> {
    const device = await this.online(deviceId, 'pc')
    const page = await this.fleet.get(device.id)
    const busy = this.jobs.running(device.id)
    if (busy?.kind === 'ai') throw new HttpError(409, 'the AI is already working on this PC')
    return this.jobs.start('ai', device.id, operator, async (control) => {
      const ctx = scopedContext(
        {
          mesh: this.fleet.mesh,
          audit: this.audit,
          operator,
          isRecognized: (id: string) => this.fleet.isRecognized(id),
          approveCommand: this.approvals ? (request) => this.approvals!.request(request, operator, { source: 'panel', job: control.job }) : undefined,
          grant,
        },
        [page],
      )
      const prompt = [
        `An IT operator (${operator}) is looking at the PC "${page.name}" in the IT panel.`,
        `Work only on this PC. Answer in ${messages().ai.language}, in plain words, in a few lines.`,
        `The problem, in the operator's words: ${problem}`,
      ].join('\n')
      return this.answer(ctx, prompt, (tools) => {
        for (const tool of tools) control.finish(control.step(tool, tool), '')
      })
    })
  }

  private async online(deviceId: string, kind?: Device['kind']): Promise<Device> {
    this.fleet.invalidate()
    const device = await this.fleet.meshDevice(deviceId)
    if (kind && device.kind !== kind) throw new HttpError(400, kind === 'pc' ? 'this works only on a PC' : 'this works only on a phone')
    if (!device.online) throw new HttpError(409, 'the device is not connected right now')
    this.requireRecognized(device)
    return device
  }

  private requireRecognized(device: Device): void {
    if (!this.fleet.isRecognized(device.id)) throw new HttpError(409, 'confirm who this device belongs to before acting on it')
  }

  private async nameOf(device: Device): Promise<string> {
    return (await this.fleet.get(device.id)).name
  }
}
