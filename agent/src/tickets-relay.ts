import { SlackRelay } from './relay.ts'

export type TicketsRelayConfig = { url: string; secret: string }

type DirectEvent = {
  type?: string
  subtype?: string
  channel?: string
  channel_type?: string
  user?: string
  bot_id?: string
  ts?: string
  thread_ts?: string
}

export function ticketsRelayConfig(env: NodeJS.ProcessEnv = process.env): TicketsRelayConfig | null {
  const url = env.TICKETS_RELAY_URL?.trim()
  if (!url) return null
  const { protocol } = new URL(url)
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error('TICKETS_RELAY_URL must be an http or https address')
  const secret = env.TICKETS_RELAY_SECRET?.trim()
  if (!secret) throw new Error('TICKETS_RELAY_URL is set but TICKETS_RELAY_SECRET is empty')
  return { url, secret }
}

export function isPersonDirectMessage(event: DirectEvent | undefined): event is DirectEvent & { channel: string; ts: string } {
  if (!event || event.type !== 'message' || event.channel_type !== 'im') return false
  if (event.bot_id || !event.user || !event.channel || !event.ts) return false
  return event.subtype === undefined || event.subtype === 'file_share' || event.subtype === 'thread_broadcast'
}

export type TicketsRelayDeps = {
  relay: Pick<SlackRelay, 'forward'>
  warn: (channel: string, threadTs: string) => Promise<void>
}

export const MAX_WARNED_THREADS = 1_000

export class TicketsRelay {
  private readonly warned = new Set<string>()

  constructor(private readonly deps: TicketsRelayDeps) {}

  static fromConfig(config: TicketsRelayConfig, warn: TicketsRelayDeps['warn']): TicketsRelay {
    return new TicketsRelay({ relay: new SlackRelay({ url: config.url, channels: new Set(), actions: [], secret: config.secret }), warn })
  }

  get warnedThreads(): number {
    return this.warned.size
  }

  async handle(body: object, event: DirectEvent | undefined): Promise<boolean> {
    if (!isPersonDirectMessage(event)) return false
    if (await this.deps.relay.forward(body)) return true
    const threadTs = event.thread_ts ?? event.ts
    const key = `${event.channel}:${threadTs}`
    if (!this.warned.has(key)) {
      this.warned.add(key)
      if (this.warned.size > MAX_WARNED_THREADS) this.warned.delete(this.warned.values().next().value as string)
      await this.deps.warn(event.channel, threadTs).catch((error: unknown) => console.error('tickets relay warning failed', error instanceof Error ? error.message : error))
    }
    return true
  }
}
