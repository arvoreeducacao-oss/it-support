import type { ToolSet } from 'ai'
import { z } from 'zod'
import type { Approvals, Decision } from '../api/approvals.ts'
import { type Fleet, type PanelDevice, ownDevices } from '../api/fleet.ts'
import type { Guards } from '../api/guard.ts'
import { type Knowledge, inventoryLookupTool } from '../api/knowledge.ts'
import { buildTools } from '../tools.ts'
import { buildPhoneTools } from '../phone-tools.ts'
import { scopedContext } from '../asker.ts'
import type { Audit } from '../audit.ts'
import { approveOnComputer } from '../guard-messages.ts'
import type { Outbox, Requester } from '../requester.ts'
import { waitingAccessGate } from './access-gate.ts'
import type { RequestScope } from './scope.ts'

export type ItToolsDeps = {
  fleet: Fleet
  audit: Audit
  guards: Guards
  approvals: Approvals
  remote: boolean
  autonomous: boolean
  requesterFor: (slackId: string) => Promise<Requester>
  outbox: (channel: string, threadTs: string) => Outbox
  vpnTools: (requester: Requester, out: Outbox, channel: string) => ToolSet
  installerTools?: (requester: Requester, out: Outbox, channel: string) => ToolSet
  accountTools: (requester: Requester) => ToolSet
  knowledge: (personId: number) => Promise<Knowledge | null>
  ownerEmailOf: (deviceId: string) => Promise<string | null>
  pending: PendingApprovals
}

export class Waiting extends Error {}

type Entry = { decision: Decision | null; at: number }

const DECIDED_KEPT_MS = 60 * 60_000
const WAITING_KEPT_MS = 24 * 60 * 60_000

export class PendingApprovals {
  private entries = new Map<string, Entry>()

  constructor(private readonly now: () => number = Date.now) {}

  private prune(): void {
    const now = this.now()
    for (const [key, entry] of this.entries) {
      if (now - entry.at >= (entry.decision ? DECIDED_KEPT_MS : WAITING_KEPT_MS)) this.entries.delete(key)
    }
  }

  get size(): number {
    return this.entries.size
  }

  async decide(key: string, ask: () => Promise<Decision>): Promise<Decision> {
    this.prune()
    const entry = this.entries.get(key)
    if (!entry) {
      const fresh: Entry = { decision: null, at: this.now() }
      this.entries.set(key, fresh)
      void ask()
        .then((decision) => {
          fresh.decision = decision
          fresh.at = this.now()
        })
        .catch(() => {
          if (this.entries.get(key) === fresh) this.entries.delete(key)
        })
      throw new Waiting('An IT operator must approve this in the IT panel first. Tell the person it is waiting for IT, and call the tool again with the same arguments later.')
    }
    if (!entry.decision) throw new Waiting('Still waiting for an IT operator to approve this in the IT panel. Call the tool again with the same arguments later.')
    this.entries.delete(key)
    return entry.decision
  }
}

export const MCP_TOOLS = {
  check_vpn: 'check_vpn',
  send_vpn_profile: 'send_vpn_link',
  list_vpn_tools: 'list_vpn_tools',
  send_cloudflare_setup: 'send_cloudflare_setup',
  diagnose: 'diagnose',
  run_command: 'run_command',
  notify_on_screen: 'notify_on_screen',
  diagnose_phone: 'diagnose_phone',
  phone_action: 'phone_action',
  notify_phone: 'notify_phone',
  send_installer: 'send_installer',
  inventory_lookup: 'inventory_lookup',
  find_my_slack_accounts: 'find_my_slack_accounts',
} as const

export const LIST_DEVICES = 'list_devices'

export function listDevicesTool(tools: ToolSet): ToolSet[string] {
  return {
    description: "List the requester's own computers and phones, with whether each is on or connected. Use before acting on a device.",
    inputSchema: z.object({}),
    execute: async (input: unknown, options: unknown) => {
      const parts: string[] = []
      for (const name of ['list_pcs', 'list_phones']) {
        const run = tools[name]?.execute
        if (run) parts.push(String(await run(input as never, options as never)))
      }
      return parts.join('\n') || 'Remote access to devices is off.'
    },
  } as ToolSet[string]
}

export async function itTools(deps: ItToolsDeps, scope: RequestScope): Promise<ToolSet> {
  const requester = await deps.requesterFor(scope.slackId)
  const out = deps.outbox(scope.channel, scope.threadTs)
  const tools: ToolSet = {}
  if (deps.remote) {
    const devices: PanelDevice[] = ownDevices(await deps.fleet.list().catch(() => []), requester.personId)
    const holder = `request:${scope.request.id}`
    const ctx = scopedContext(
      {
        mesh: deps.fleet.mesh,
        audit: deps.audit,
        operator: requester.slackId,
        isRecognized: (deviceId) => deps.fleet.isRecognized(deviceId),
        approveCommand:
          deps.autonomous && requester.operator
            ? undefined
            : (request) =>
                deps.pending.decide(`${scope.request.id}|${request.deviceId}|${request.command}`, () =>
                  deps.approvals.request(request, requester.slackId, { source: 'slack' }),
                ),
        guard: waitingAccessGate({
          guards: deps.guards,
          online: async (deviceId) => {
            deps.fleet.invalidate()
            return (await deps.fleet.get(deviceId).catch(() => null))?.online ?? false
          },
          audit: deps.audit,
          holder,
          email: requester.slackEmail ?? null,
          ownerEmail: deps.ownerEmailOf,
          text: scope.request.title ?? scope.request.id,
          reason: scope.request.title ?? scope.request.id,
          notify: (deviceName, kind) => out.reply(approveOnComputer(deviceName, kind === 'pc')),
        }),
      },
      devices,
    )
    const { screen_link: _screen, ...pcTools } = buildTools(ctx)
    const { phone_screen_link: _phoneScreen, ...phoneTools } = buildPhoneTools(ctx)
    Object.assign(tools, pcTools, phoneTools)
    Object.assign(tools, deps.installerTools?.(requester, out, scope.channel) ?? {})
  }
  Object.assign(tools, deps.vpnTools(requester, out, scope.channel), deps.accountTools(requester))
  const knowledge = requester.personId ? await deps.knowledge(requester.personId).catch(() => null) : null
  if (knowledge) tools.inventory_lookup = inventoryLookupTool(knowledge)
  return tools
}

const PLACEHOLDER: Requester = { slackId: '', personId: null, name: null, operator: false, slackEmail: null }

const SILENT: Outbox = { reply: async () => undefined }

export function catalogTools(deps: Omit<ItToolsDeps, 'pending'>): ToolSet {
  const tools: ToolSet = {}
  if (deps.remote) {
    const ctx = { mesh: deps.fleet.mesh, audit: deps.audit, operator: '', isRecognized: () => false, allowedDevices: new Set<string>(), approveCommand: deps.autonomous ? undefined : async () => ({ approved: false }) }
    Object.assign(tools, buildTools(ctx), buildPhoneTools(ctx), deps.installerTools?.(PLACEHOLDER, SILENT, 'D') ?? {})
  }
  Object.assign(tools, deps.vpnTools(PLACEHOLDER, SILENT, 'D'), deps.accountTools(PLACEHOLDER))
  tools.inventory_lookup = inventoryLookupTool({ personId: 0, items: [], owners: [], parts: [] })
  return tools
}
