import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'

const MAX_BODY_BYTES = 64 * 1024
const MAX_REQUEST_BYTES = 4 * 1024 * 1024
const SIGNATURE_HEADER = 'gap-signature'
const SIGNED_HEADERS = [
  'content-length',
  'content-md5',
  'content-type',
  'date',
  'authorization',
  'x-forwarded-user',
  'x-forwarded-email',
  'x-forwarded-preferred-user',
  'x-forwarded-access-token',
  'cookie',
  'gap-auth',
]

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export type Operator = { email: string; admin: boolean }

export function panelAdmins(value = process.env.PANEL_ADMINS): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  )
}

export type PanelSession = { credentialId: string }

export type SessionCheck = { find: (req: IncomingMessage, operator: Operator) => PanelSession | null; required: boolean }

export type Request = {
  method: string
  path: string
  params: Record<string, string>
  query: URLSearchParams
  operator: Operator
  session: PanelSession | null
  body: (maxBytes?: number) => Promise<unknown>
  req: IncomingMessage
  res: ServerResponse
}

function withShortNodeIds(pathname: string): string {
  return pathname.replace(/^\/api\/devices\/node\/+/, '/api/devices/')
}

export function inProduction(): boolean {
  return process.env.NODE_ENV === 'production'
}

export function devOperator(): string | undefined {
  return inProduction() ? undefined : process.env.PANEL_DEV_OPERATOR
}

export function proxySignatureKey(value = process.env.PANEL_PROXY_SIGNATURE_KEY): string | null {
  if (!value) return null
  const [algorithm, ...key] = value.split(':')
  if (algorithm !== 'sha256' || !key.join(':')) throw new Error('PANEL_PROXY_SIGNATURE_KEY must be sha256:<key>, the same value as the proxy signature key')
  return key.join(':')
}

export function stringToSign(req: IncomingMessage): string {
  const target = (req.url ?? '/').split('#')[0]
  const queryAt = target.indexOf('?')
  const rawPath = queryAt < 0 ? target : target.slice(0, queryAt)
  const query = queryAt < 0 ? '' : target.slice(queryAt + 1)
  let path: string
  try {
    path = decodeURIComponent(rawPath)
  } catch {
    throw new HttpError(400, 'bad path')
  }
  const headers = SIGNED_HEADERS.map((name) => (req.headersDistinct[name] ?? []).join(','))
  return [req.method ?? 'GET', ...headers, query ? `${path}?${query}` : path, ''].join('\n')
}

export function proxySignature(req: IncomingMessage, body: Buffer, key: string): string {
  return `sha256 ${createHmac('sha256', key).update(stringToSign(req)).update(body).digest('base64')}`
}

export function requireProxySignature(req: IncomingMessage, body: Buffer, key = proxySignatureKey()): void {
  if (key === null) return
  const sent = req.headers[SIGNATURE_HEADER]
  const given = Buffer.from(typeof sent === 'string' ? sent : '')
  const expected = Buffer.from(proxySignature(req, body, key))
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, 'not signed in')
}

export function operatorFrom(req: IncomingMessage): Operator {
  const header = req.headers['x-forwarded-email']
  const email = (Array.isArray(header) ? header[0] : header)?.trim().toLowerCase() || devOperator()
  if (!email) throw new HttpError(401, 'not signed in')
  return { email, admin: panelAdmins().has(email) }
}

export function guardMutation(req: IncomingMessage): void {
  if (req.method === 'GET' || req.method === 'HEAD') return
  if (req.headers['x-requested-with'] !== 'panel') throw new HttpError(403, 'missing panel header')
  const origin = req.headers.origin
  if (!origin) return
  const allowed = [req.headers.host, req.headers['x-forwarded-host']].flat().filter(Boolean)
  if (!allowed.includes(new URL(origin).host)) throw new HttpError(403, 'cross-site request')
}

export async function readBody(req: IncomingMessage, maxBytes = MAX_REQUEST_BYTES): Promise<Buffer> {
  if (req.method === 'GET' || req.method === 'HEAD') return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > maxBytes) throw new HttpError(413, 'body too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

export function jsonFrom(req: IncomingMessage, body: Buffer, maxBytes = MAX_BODY_BYTES): unknown {
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'send JSON')
  if (body.length > maxBytes) throw new HttpError(413, 'body too large')
  try {
    return JSON.parse(body.toString('utf8') || '{}')
  } catch {
    throw new HttpError(400, 'invalid JSON')
  }
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new HttpError(400, result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '))
  return result.data
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

type Handler = (req: Request) => Promise<unknown> | unknown

export type Access = 'session' | 'open'

type Route = { method: string; pattern: RegExp; keys: string[]; handler: Handler; access: Access }

export class Router {
  private routes: Route[] = []

  constructor(private readonly sessions?: SessionCheck) {}

  on(method: string, path: string, handler: Handler, access: Access = 'session'): this {
    const keys: string[] = []
    const pattern = new RegExp(
      `^${path.replace(/:([a-zA-Z]+)/g, (_, key: string) => {
        keys.push(key)
        return '([^/]+)'
      })}$`,
    )
    this.routes.push({ method, pattern, keys, handler, access })
    return this
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const match = this.match(req.method ?? 'GET', withShortNodeIds(url.pathname))
      if (!match) throw new HttpError(404, 'not found')
      const raw = await readBody(req)
      requireProxySignature(req, raw)
      guardMutation(req)
      const operator = operatorFrom(req)
      const session = this.sessions?.find(req, operator) ?? null
      if (match.route.access === 'session' && this.sessions?.required && !session) throw new HttpError(401, 'passkey required')
      const request: Request = {
        method: req.method ?? 'GET',
        path: url.pathname,
        params: match.params,
        query: url.searchParams,
        operator,
        session,
        body: async (maxBytes) => jsonFrom(req, raw, maxBytes),
        req,
        res,
      }
      const result = await match.route.handler(request)
      if (res.headersSent) return
      if (result === undefined) {
        res.writeHead(204, { 'cache-control': 'no-store' }).end()
        return
      }
      sendJson(res, 200, result)
    } catch (error) {
      if (res.headersSent) return
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message })
        return
      }
      console.error(error)
      sendJson(res, 502, { error: error instanceof Error ? error.message : 'unexpected error' })
    }
  }

  private match(method: string, path: string): { route: Route; params: Record<string, string> } | undefined {
    for (const route of this.routes) {
      if (route.method !== method) continue
      const found = route.pattern.exec(path)
      if (!found) continue
      const params: Record<string, string> = {}
      route.keys.forEach((key, index) => {
        params[key] = decodeURIComponent(found[index + 1])
      })
      return { route, params }
    }
    return undefined
  }
}
