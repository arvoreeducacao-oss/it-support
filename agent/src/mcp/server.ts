import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { ToolSet } from 'ai'
import { z } from 'zod'
import type { Audit } from '../audit.ts'
import { LIST_DEVICES, MCP_TOOLS, Waiting, listDevicesTool } from './it-tools.ts'
import { IdentityRefused, type PolenCaller } from './polen-identity.ts'
import { type RequestScope, ScopeRefused } from './scope.ts'

export type McpDeps = {
  serviceKey: string
  verify: (authorization: string | undefined) => Promise<PolenCaller>
  scope: (requestId: string) => Promise<RequestScope>
  tools: (scope: RequestScope) => Promise<ToolSet>
  catalog: () => ToolSet
  audit: Audit
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const MAX_BODY_BYTES = 1024 * 1024

export const SERVICE_KEY_HEADER = 'x-connector-key'

const digest = (value: string) => createHash('sha256').update(value).digest()

export function serviceKeyMatches(expected: string, given: string | string[] | undefined): boolean {
  if (!expected || typeof given !== 'string' || !given) return false
  return timingSafeEqual(digest(expected), digest(given))
}

const REQUEST_FIELD = z.string().min(1).max(40).describe('the id of the IT board request you are working on, like TI-12; the tool acts only for the person who opened it')

const reply = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) })

function shapeOf(definition: ToolSet[string] | undefined): Record<string, z.ZodType> {
  const schema = definition?.inputSchema as { shape?: Record<string, z.ZodType> } | undefined
  return schema?.shape ?? {}
}

export async function runTool(deps: McpDeps, caller: PolenCaller, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const { request, ...input } = args
  const id = typeof request === 'string' ? request.trim() : ''
  await deps.audit.record({ operator: caller.subject, pc: 'MCP', action: `mcp: ${name}`, detail: id })
  let scope: RequestScope
  try {
    scope = await deps.scope(id)
  } catch (error) {
    if (error instanceof ScopeRefused) return reply(error.message, true)
    console.error('mcp scope failed', error instanceof Error ? error.message : error)
    return reply('The IT board could not be read right now. Try again in a minute.', true)
  }
  const tools = await deps.tools(scope)
  const source = MCP_TOOLS[name as keyof typeof MCP_TOOLS]
  const target = name === LIST_DEVICES ? listDevicesTool(tools) : source ? tools[source] : undefined
  if (!target?.execute) return reply('This tool is not available for this request.', true)
  try {
    const result = await target.execute(input as never, { toolCallId: randomUUID(), messages: [] } as never)
    return reply(typeof result === 'string' ? result : JSON.stringify(result))
  } catch (error) {
    if (error instanceof Waiting) return reply(error.message)
    const message = error instanceof Error ? error.message : String(error)
    console.error('mcp tool failed', name, message)
    return reply(message.startsWith('Refused:') ? message : `The tool failed: ${message}`, true)
  }
}

export function mcpServerFor(deps: McpDeps, caller: PolenCaller): McpServer {
  const server = new McpServer({ name: 'it-support', version: '0.1.0' })
  const catalog = deps.catalog()
  const register = (name: string, definition: ToolSet[string] | undefined) => {
    if (!definition) return
    server.registerTool(
      name,
      { description: definition.description ?? name, inputSchema: { request: REQUEST_FIELD, ...shapeOf(definition) } },
      (args: Record<string, unknown>) => runTool(deps, caller, name, args),
    )
  }
  if (catalog.list_pcs || catalog.list_phones) register(LIST_DEVICES, listDevicesTool(catalog))
  for (const [name, source] of Object.entries(MCP_TOOLS)) register(name, catalog[source])
  return server
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined)
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

export async function handleMcp(deps: McpDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname
  if (path === '/healthz' && req.method === 'GET') {
    sendJson(res, 200, { ok: true })
    return
  }
  if (path !== '/mcp') {
    sendJson(res, 404, { error: 'not found' })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'method not allowed' }, id: null })
    return
  }
  if (!serviceKeyMatches(deps.serviceKey, req.headers[SERVICE_KEY_HEADER])) {
    sendJson(res, 401, { error: 'service key refused' })
    return
  }
  let caller: PolenCaller
  try {
    caller = await deps.verify(req.headers.authorization)
  } catch (error) {
    const reason = error instanceof IdentityRefused ? error.message : 'identity could not be checked'
    if (!(error instanceof IdentityRefused)) console.error('mcp identity failed', error instanceof Error ? error.message : error)
    sendJson(res, 401, { error: reason })
    return
  }
  let body: unknown
  try {
    body = await readBody(req)
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : 'bad request' })
    return
  }
  const server = mcpServerFor(deps, caller)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}

export function startMcpServer(deps: McpDeps, port: number, host: string): Server {
  const server = createServer((req, res) => {
    handleMcp(deps, req, res).catch((error: unknown) => {
      console.error('mcp request failed', error instanceof Error ? error.message : error)
      if (!res.headersSent) sendJson(res, 500, { error: 'unexpected error' })
    })
  })
  server.listen(port, host, () => console.log(`IT tools MCP listening on ${host}:${port}`))
  return server
}
