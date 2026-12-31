import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

export type PropolisRequest = {
  id: string
  board: string
  stage: string
  title: string | null
  requesterSlackId: string | null
  slack: { channel: string; threadTs: string; source: string } | null
}

export type ReadRequest = (id: string) => Promise<PropolisRequest | null>

export type PropolisConfig = { url: string; token: string; board: string }

export function propolisFromEnv(env: NodeJS.ProcessEnv = process.env): PropolisConfig | null {
  const url = env.PROPOLIS_MCP_URL?.trim()
  const token = env.PROPOLIS_TOKEN?.trim()
  if (!url || !token) return null
  return { url, token, board: env.PROPOLIS_BOARD?.trim() || 'ti' }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

export function parseRequest(raw: string): PropolisRequest | null {
  let data: Record<string, unknown>
  try {
    data = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
  const id = text(data.id)
  const board = text(data.board)
  const stage = text(data.stage)
  if (!id || !board || !stage) return null
  const slack = data.slack && typeof data.slack === 'object' ? (data.slack as Record<string, unknown>) : null
  const channel = text(slack?.channel)
  const threadTs = text(slack?.thread_ts) ?? text(slack?.threadTs)
  return {
    id,
    board,
    stage,
    title: text(data.title),
    requesterSlackId: text(data.requester_slack_id),
    slack: channel && threadTs ? { channel, threadTs, source: text(slack?.source) ?? '' } : null,
  }
}

export function propolisReader(config: PropolisConfig): ReadRequest {
  return async (id) => {
    const client = new Client({ name: 'it-support', version: '0.1.0' })
    const transport = new StreamableHTTPClientTransport(new URL(config.url), {
      requestInit: { headers: { authorization: `Bearer ${config.token}` } },
    })
    await client.connect(transport)
    try {
      const result = (await client.callTool({ name: 'get_request', arguments: { id } })) as { content?: { type: string; text?: string }[]; isError?: boolean }
      if (result.isError) return null
      const body = result.content?.find((part) => part.type === 'text')?.text
      return body ? parseRequest(body) : null
    } finally {
      await client.close().catch(() => undefined)
    }
  }
}
