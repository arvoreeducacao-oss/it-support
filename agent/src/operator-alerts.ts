import type { PendingApprovalView } from './api/approvals.ts'
import type { GuardLost, GuardOutside } from './api/guard.ts'
import { messages } from './i18n.ts'
import type { Term } from './terms.ts'

export type Blocks = Record<string, unknown>[]

export type SlackMessage = { channel: string; ts: string }

export type ChatClient = {
  openDm: (user: string) => Promise<string>
  post: (channel: string, text: string, blocks?: Blocks, threadTs?: string) => Promise<string | undefined>
  update: (channel: string, ts: string, text: string, blocks?: Blocks) => Promise<void>
}

export type AlertDeps = {
  client: ChatClient
  operators: string[]
  panelUrl: string
  nameOf: (who: string) => Promise<string>
  log?: (message: string) => void
}

export const button = (text: string, action: string, value: string, style?: 'primary' | 'danger') => ({
  type: 'button',
  action_id: action,
  value,
  text: { type: 'plain_text', text },
  ...(style ? { style } : {}),
})

export const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } })

const COMMAND_CHUNK = 2_900

const SLACK_MENTION = /^<@([A-Z0-9]+)>$/
const SLACK_ID = /^[UW][A-Z0-9]+$/

export function plain(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function verbatim(reason: string, command: string): Record<string, unknown> {
  const chunks: string[] = []
  for (let start = 0; start < command.length; start += COMMAND_CHUNK) chunks.push(command.slice(start, start + COMMAND_CHUNK))
  return {
    type: 'rich_text',
    elements: [
      { type: 'rich_text_section', elements: [{ type: 'text', text: reason || ' ' }] },
      ...(chunks.length ? chunks : [' ']).map((chunk) => ({ type: 'rich_text_preformatted', elements: [{ type: 'text', text: chunk }] })),
    ],
  }
}

export function slackUserOf(who: string): string | null {
  const mentioned = SLACK_MENTION.exec(who)?.[1]
  if (mentioned) return mentioned
  return SLACK_ID.test(who) ? who : null
}

export class OperatorAlerts {
  private dms = new Map<string, string>()
  private approvalMessages = new Map<string, SlackMessage[]>()
  private warnedMissingDm = false

  constructor(private readonly deps: AlertDeps) {}

  async guardLost(lost: GuardLost): Promise<void> {
    const { guard } = messages()
    const where = lost.moved ? guard.lostMoved : guard.lostNotMoved
    const text = guard.lost(plain(lost.name), guard.lostReasons[lost.reason], where)
    await this.send(this.deps.operators, text, [section(text), this.openActions(this.deviceLink(lost.node))])
  }

  async guardOutside(outside: GuardOutside): Promise<void> {
    const text = messages().guard.outside(plain(outside.name))
    await this.send(this.deps.operators, text, [section(text), this.openActions(this.deviceLink(outside.node))])
  }

  async termProblem(term: Term): Promise<void> {
    const text = messages().alerts.termProblem(plain(term.personName), plain(term.itemLabel))
    await this.send(this.deps.operators, text, [section(text), this.openActions(`${this.deps.panelUrl}/inventory/${term.itemId}`)])
  }

  async approvalRequested(approval: PendingApprovalView): Promise<void> {
    const requester = slackUserOf(approval.requestedBy)
    if (!requester) return
    const { alerts } = messages()
    const who = await this.deps.nameOf(`<@${requester}>`)
    const blocks = [
      section(alerts.approvalHead(plain(who), plain(approval.deviceName))),
      verbatim(approval.reason, approval.command),
      { type: 'actions', elements: [button(alerts.approve, 'approve', approval.id, 'primary'), button(alerts.reject, 'reject', approval.id, 'danger')] },
    ]
    const fallback = plain(alerts.approvalFallback(approval.deviceName, approval.reason))
    const sent = await this.send(
      this.deps.operators.filter((user) => user !== requester),
      fallback,
      blocks,
    )
    if (sent.length) this.approvalMessages.set(approval.id, sent)
  }

  async approvalDecided(approval: PendingApprovalView, decision: { approved: boolean; by: string }): Promise<void> {
    const sent = this.approvalMessages.get(approval.id) ?? []
    this.approvalMessages.delete(approval.id)
    const text = `${messages().alerts.decided(decision.approved, plain(await this.deps.nameOf(decision.by)))} · ${plain(approval.deviceName)} · ${plain(approval.reason)}`
    await this.replace(sent, text, [section(text)])
  }

  private deviceLink(node: string): string {
    return `${this.deps.panelUrl}/devices/${encodeURIComponent(node.replace(/^node\/+/, ''))}`
  }

  private openActions(url: string) {
    return { type: 'actions', elements: [{ type: 'button', action_id: 'open_panel', text: { type: 'plain_text', text: messages().alerts.openPanel }, url }] }
  }

  private async send(users: string[], text: string, blocks?: Blocks): Promise<SlackMessage[]> {
    const sent = await Promise.all(
      users.map(async (user) => {
        const channel = await this.dm(user)
        if (!channel) return null
        const ts = await this.deps.client.post(channel, text, blocks).catch((error) => this.fail('post', error))
        return ts ? { channel, ts } : null
      }),
    )
    return sent.filter((message): message is SlackMessage => message !== null)
  }

  private async replace(messages: SlackMessage[], text: string, blocks?: Blocks): Promise<void> {
    await Promise.all(messages.map((message) => this.deps.client.update(message.channel, message.ts, text, blocks).catch((error) => this.fail('update', error))))
  }

  private async dm(user: string): Promise<string | null> {
    const known = this.dms.get(user)
    if (known) return known
    try {
      const channel = await this.deps.client.openDm(user)
      this.dms.set(user, channel)
      return channel
    } catch (error) {
      if (!this.warnedMissingDm) {
        this.warnedMissingDm = true
        this.fail('open DM (the app needs im:write)', error)
      }
      return null
    }
  }

  private fail(what: string, error: unknown): undefined {
    const log = this.deps.log ?? console.error
    log(`operator alert ${what} failed: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
