import type pkg from '@slack/bolt'

type App = InstanceType<typeof pkg.App>

export type SlackFile = {
  name?: string
  mimetype?: string
  size?: number
  url_private?: string
  url_private_download?: string
  thumb_1024?: string
  thumb_720?: string
  thumb_480?: string
}

export type SlackUser = {
  deleted?: boolean
  is_bot?: boolean
  is_restricted?: boolean
  is_ultra_restricted?: boolean
  is_stranger?: boolean
  team_id?: string
  enterprise_user?: { enterprise_id?: string }
}

export type Workspace = { teamId: string; enterpriseId: string | null }

export function belongsToWorkspace(user: SlackUser | null | undefined, workspace: Workspace): boolean {
  if (!user || user.deleted || user.is_bot || user.is_restricted || user.is_ultra_restricted || user.is_stranger) return false
  if (user.team_id === workspace.teamId) return true
  return workspace.enterpriseId !== null && user.enterprise_user?.enterprise_id === workspace.enterpriseId
}

export type DirectMessage = { text: string; channel: string; threadTs: string; user: string; files: SlackFile[] }

type MessageEvent = {
  type?: string
  subtype?: string
  channel?: string
  channel_type?: string
  user?: string
  bot_id?: string
  text?: string
  ts?: string
  thread_ts?: string
  files?: SlackFile[]
}

export function isTopLevelDirectMessage(event: MessageEvent): boolean {
  if (event.type !== 'message' || event.channel_type !== 'im') return false
  if (event.thread_ts || event.bot_id || !event.user || !event.channel || !event.ts) return false
  return event.subtype === undefined || event.subtype === 'file_share'
}

export function describeMessage(event: MessageEvent): string {
  return `slack message channel=${event.channel ?? '?'} user=${event.user ?? event.bot_id ?? '?'} thread=${event.thread_ts ? 'yes' : 'no'}`
}

export function logIncomingMessages(app: App, log: (line: string) => void = console.log): void {
  app.use(async ({ payload, next }) => {
    const event = payload as MessageEvent
    if (event.type === 'message') log(describeMessage(event))
    await next()
  })
}

export function answerTopLevelDirectMessages(app: App, answer: (message: DirectMessage) => Promise<string | null>): void {
  app.message(async ({ message, client }) => {
    const event = message as MessageEvent
    if (!isTopLevelDirectMessage(event)) return
    const reply = await answer({ text: event.text ?? '', channel: event.channel!, threadTs: event.ts!, user: event.user!, files: event.files ?? [] })
    if (reply) await client.chat.postMessage({ channel: event.channel!, thread_ts: event.ts!, text: reply })
  })
}
