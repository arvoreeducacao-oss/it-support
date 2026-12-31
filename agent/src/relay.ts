import { createHmac } from 'node:crypto'

export const RELAY_TIMESTAMP_HEADER = 'x-relay-timestamp'
export const RELAY_SIGNATURE_HEADER = 'x-relay-signature'
const RELAY_TIMEOUT_MS = 10_000

export type RelayConfig = {
  url: string
  channels: ReadonlySet<string>
  actions: readonly string[]
  secret: string | null
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function relayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig | null {
  const url = env.SLACK_RELAY_URL?.trim()
  if (!url) return null
  const protocol = new URL(url).protocol
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error('SLACK_RELAY_URL must be an http or https address')
  const channels = list(env.SLACK_RELAY_CHANNELS)
  if (!channels.length) throw new Error('SLACK_RELAY_URL is set but SLACK_RELAY_CHANNELS is empty')
  return { url, channels: new Set(channels), actions: list(env.SLACK_RELAY_ACTIONS), secret: env.SLACK_RELAY_SECRET?.trim() || null }
}

export function relaySignature(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`v1:${timestamp}:${body}`).digest('hex')}`
}

type Send = (url: string, init: RequestInit) => Promise<Response>

export class SlackRelay {
  constructor(
    private readonly config: RelayConfig,
    private readonly send: Send = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get actions(): readonly string[] {
    return this.config.actions
  }

  owns(channel: string | undefined): boolean {
    return channel !== undefined && this.config.channels.has(channel)
  }

  async forward(payload: object): Promise<boolean> {
    if (!this.config.secret) return false
    const { token: _verificationToken, ...rest } = payload as Record<string, unknown>
    const body = JSON.stringify(rest)
    const timestamp = String(Math.floor(this.now() / 1000))
    try {
      const response = await this.send(this.config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RELAY_TIMESTAMP_HEADER]: timestamp,
          [RELAY_SIGNATURE_HEADER]: relaySignature(this.config.secret, timestamp, body),
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      })
      return response.ok
    } catch {
      return false
    }
  }
}
