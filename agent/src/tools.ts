import { tool } from 'ai'
import { z } from 'zod'
import type { ApprovalRequest, Decision } from './api/approvals.ts'
import type { GuardGate } from './api/guard.ts'
import type { SignedGrant } from './api/passkeys.ts'
import type { Audit } from './audit.ts'
import { DIAGNOSTICS, type Diagnostic, findDiagnostic } from './diagnostics.ts'
import type { Device, DeviceKind, Mesh } from './mesh.ts'

export type Context = {
  mesh: Mesh
  audit: Audit
  operator: string
  isRecognized: (deviceId: string) => boolean
  devices?: () => Promise<Device[]>
  allowedDevices?: ReadonlySet<string>
  approveCommand?: (request: ApprovalRequest) => Promise<Decision>
  grant?: SignedGrant | null
  guard?: GuardGate
}

export async function gate(ctx: Context, request: ApprovalRequest, kind: 'command' | 'phone action'): Promise<string | null> {
  if (!ctx.approveCommand) {
    await ctx.audit.record({ operator: ctx.operator, pc: request.pc, deviceId: request.deviceId, action: `${kind} run by the AI`, detail: `${request.reason}\n${request.command}` })
    return null
  }
  const decision = await ctx.approveCommand(request)
  if (!decision.approved) {
    await ctx.audit.record({ operator: ctx.operator, pc: request.pc, deviceId: request.deviceId, action: `${kind} rejected`, detail: request.command, approvedBy: decision.by })
    return `The ${kind} was rejected${decision.by ? ` by ${decision.by}` : ''}.`
  }
  await ctx.audit.record({ operator: ctx.operator, pc: request.pc, deviceId: request.deviceId, action: `${kind} approved`, detail: `${request.reason}\n${request.command}`, approvedBy: decision.by })
  return null
}

const COMPUTERS: DeviceKind[] = ['pc', 'mac', 'linux']

export function notRegistered(kind: DeviceKind): string {
  const noun = kind === 'phone' ? 'phone' : 'PC'
  return `No ${noun} is registered to this person in the IT panel.`
}

export async function visibleDevices(ctx: Context): Promise<Device[]> {
  const devices = await (ctx.devices ? ctx.devices() : ctx.mesh.listDevices())
  const allowed = ctx.allowedDevices
  return allowed ? devices.filter((device) => allowed.has(device.id)) : devices
}

export function clamp(text: string, max = 6_000): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… (output trimmed; ask for a narrower slice)`
}

export async function findDevice(
  ctx: Context,
  target: string,
  kind: DeviceKind,
): Promise<{ id: string; name: string; kind: DeviceKind } | string> {
  const noun = kind === 'phone' ? 'phone' : 'PC'
  const lister = kind === 'phone' ? 'list_phones' : 'list_pcs'
  const kinds: DeviceKind[] = kind === 'pc' ? COMPUTERS : [kind]
  const devices = (await visibleDevices(ctx)).filter((d) => kinds.includes(d.kind))
  const needle = target.trim().toLowerCase()
  const matches = devices.filter((d) => d.id === target || d.name.toLowerCase().includes(needle))
  if (matches.length === 0) {
    if (ctx.allowedDevices && devices.length === 0) return notRegistered(kind)
    return `No ${noun} matches "${target}". Use ${lister} to see the names.`
  }
  const guarded = matches.length === 1 && ctx.guard?.covers(matches[0].id) ? matches[0] : null
  if (guarded && ctx.guard) {
    if (!ctx.isRecognized(guarded.id)) {
      return `The ${noun} "${guarded.name}" is not recognized yet: an operator must confirm in the IT panel who it belongs to before support acts on it.`
    }
    const opened = await ctx.guard.open(guarded)
    return opened === true ? { id: guarded.id, name: guarded.name, kind: guarded.kind } : opened
  }
  const online = matches.filter((d) => d.online)
  if (online.length > 1) return `More than one online ${noun} matches "${target}": ${online.map((d) => d.name).join(', ')}. Be specific.`
  if (online.length === 0) {
    if (kind === 'phone') return `The phone "${matches[0].name}" is not connected. The person must open the support app on it and tap Connect.`
    return `The PC "${matches[0].name}" is off or off the network right now.`
  }
  const device = online[0]
  if (!ctx.isRecognized(device.id)) {
    return `The ${noun} "${device.name}" is not recognized yet: an operator must confirm in the IT panel who it belongs to before support acts on it.`
  }
  if (ctx.guard && !ctx.grant && kind !== 'phone') {
    if (!ctx.guard.covers(device.id)) return unguardedComputer(device.name)
    const opened = await ctx.guard.open(device)
    if (opened !== true) return opened
  }
  return { id: device.id, name: device.name, kind: device.kind }
}

export function unguardedComputer(name: string): string {
  return (
    `The computer "${name}" has no access guard, so nobody at it can approve access and support does not act on it from Slack. Only the IT team can help on it, from the panel.`
  )
}

export const PHONE_CHANGE_NEEDS_OPERATOR =
  'Changing something on a phone needs an IT operator to confirm with their passkey in the IT panel, so it is not done from Slack. ' +
  'Guide the person to do it by hand, or tell them the IT team will help and call hand_to_team.'

function findPc(ctx: Context, target: string): Promise<{ id: string; name: string; kind: DeviceKind } | string> {
  return findDevice(ctx, target, 'pc')
}

function runOn(ctx: Context, device: { id: string; kind: DeviceKind }, script: string): Promise<string> {
  if (device.kind === 'mac') return ctx.mesh.runShell(device.id, script, { grant: ctx.grant })
  if (device.kind === 'linux') return ctx.mesh.runLinuxShell(device.id, script, { grant: ctx.grant })
  return ctx.mesh.runPowershell(device.id, script, { grant: ctx.grant })
}

function scriptFor(diagnostic: Diagnostic, kind: DeviceKind): string {
  if (kind === 'mac') return diagnostic.mac
  if (kind === 'linux') return diagnostic.linux
  return diagnostic.script
}

const KIND_LABELS: Partial<Record<DeviceKind, string>> = { mac: ' (Mac)', linux: ' (Linux)' }

export function buildTools(ctx: Context) {
  return {
    list_pcs: tool({
      description: 'List the team computers, Windows PCs, Macs and Linux computers, with name, owner, whether they are on, and the system. Use before acting on a computer.',
      inputSchema: z.object({}),
      execute: async () => {
        const pcs = (await visibleDevices(ctx)).filter((d) => COMPUTERS.includes(d.kind))
        if (pcs.length === 0) return ctx.allowedDevices ? notRegistered('pc') : 'No PC has the support program installed yet.'
        return pcs
          .map((p) => `- ${p.name}${KIND_LABELS[p.kind] ?? ''}${p.owner ? ` (${p.owner})` : ''} — ${p.online ? 'on' : 'off'} — ${p.system}`)
          .join('\n')
      },
    }),

    diagnose: tool({
      description:
        'Run a ready-made diagnostic that only reads information from a Windows PC, a Mac or a Linux computer and changes nothing. ' +
        `Options: ${DIAGNOSTICS.map((d) => `${d.key} (${d.title})`).join(', ')}.`,
      inputSchema: z.object({
        pc: z.string().describe('PC name or id'),
        type: z.enum(DIAGNOSTICS.map((d) => d.key) as [string, ...string[]]),
      }),
      execute: async ({ pc, type }) => {
        const found = await findPc(ctx, pc)
        if (typeof found === 'string') return found
        const diag = findDiagnostic(type)
        if (!diag) return `Unknown diagnostic: ${type}`
        await ctx.audit.record({ operator: ctx.operator, pc: found.name, deviceId: found.id, action: `diagnostic: ${type}` })
        const output = await runOn(ctx, found, scriptFor(diag, found.kind))
        return `### ${diag.title} — ${found.name}\n${clamp(output).trim() || '(no output)'}`
      },
    }),

    run_command: tool({
      description:
        'Run a command you wrote on a computer: PowerShell on a Windows PC, zsh on a Mac, bash on a Linux computer (sh where it has no bash). ' +
        'On a Mac and on Linux it runs as root. ' +
        'Use this when no ready-made diagnostic fits. ' +
        (ctx.approveCommand ? 'It waits for an IT operator to approve it before it runs, ' : 'It runs right away, with no one approving it, ') +
        'so write the smallest command that does the job and say in the reason what it does.',
      inputSchema: z.object({
        pc: z.string().describe('PC name or id'),
        command: z.string().describe('the script to run: PowerShell for a Windows PC, zsh for a Mac, bash for a Linux computer'),
        reason: z.string().describe('what the command does and why, in one sentence, for the IT log and the person who approves it'),
      }),
      execute: async ({ pc, command, reason }) => {
        const found = await findPc(ctx, pc)
        if (typeof found === 'string') return found
        const refused = await gate(ctx, { pc: found.name, deviceId: found.id, command, reason }, 'command')
        if (refused) return refused
        const output = await runOn(ctx, found, command)
        return `Ran on ${found.name}:\n${clamp(output).trim() || '(no output)'}`
      },
    }),

    notify_on_screen: tool({
      description: 'Show a short notice on the person screen at the PC. Use to warn you are about to look at their PC.',
      inputSchema: z.object({
        pc: z.string(),
        title: z.string(),
        message: z.string(),
      }),
      execute: async ({ pc, title, message }) => {
        const found = await findPc(ctx, pc)
        if (typeof found === 'string') return found
        await ctx.audit.record({ operator: ctx.operator, pc: found.name, deviceId: found.id, action: 'screen notice', detail: message })
        await ctx.mesh.notifyOnScreen(found.id, title, message, ctx.grant)
        return `Notice sent to the screen of ${found.name}.`
      },
    }),

    screen_link: tool({
      description:
        'Return the link to watch the PC screen live. The person at the PC must accept the connection. ' +
        'Give this link to the human operator; the AI does not control the screen.',
      inputSchema: z.object({ pc: z.string() }),
      execute: async ({ pc }) => {
        const found = await findPc(ctx, pc)
        if (typeof found === 'string') return found
        await ctx.audit.record({ operator: ctx.operator, pc: found.name, deviceId: found.id, action: 'asked for screen link' })
        return `Screen link for ${found.name} (the person must accept at the PC): ${ctx.mesh.screenLink(found.id)}`
      },
    }),
  }
}
