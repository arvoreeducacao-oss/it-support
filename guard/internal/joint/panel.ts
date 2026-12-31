import { mkdtempSync } from 'node:fs'
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GuardApi, GuardPackages, Guards, guardKeyFrom, guardPath } from '../../../agent/src/api/guard.ts'
import { Audit, listAudit } from '../../../agent/src/audit.ts'
import { openStore } from '../../../agent/src/store.ts'

const PORT = Number(process.env.PORT ?? 8097)
const dir = mkdtempSync(join(tmpdir(), 'guard-joint-panel-'))
const store = openStore(join(dir, 'panel.db'))
const panelAudit = new Audit(store, 'panel')
const guards = new Guards(store, new Audit(store, 'guard'), async (node) => node)
const api = new GuardApi(guards, { keys: () => [], revoked: () => [] }, new GuardPackages(dir))

async function json(req: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

async function dev(req: IncomingMessage, res: ServerResponse, url: URL, send: (body: unknown, status?: number) => void) {
  if (req.method === 'POST' && url.pathname === '/dev/install-output') {
    const { node, output } = await json(req)
    const jwk = guardKeyFrom(String(output ?? ''))
    if (!jwk) return send({ error: 'the guard did not report its key' }, 422)
    await guards.install(node, jwk, 'dev@example.com')
    return send({ installed: node, jwk })
  }
  if (req.method === 'POST' && url.pathname === '/dev/request') {
    const { node, reason, text, operator, grant } = await json(req)
    if (grant) return send(await guards.request({ node, kind: 'screen', asker: { type: 'operator', name: operator, grant }, reason, holder: operator }, panelAudit, operator))
    const asker = { type: 'self' as const, channel: 'slack' as const, email: 'pessoa@example.com', text: text ?? 'meu Mac está lento' }
    return send(await guards.request({ node, kind: 'ai', asker, reason: reason ?? 'Mac lento', holder: 'ticket:1' }, new Audit(store, 'slack'), asker.email))
  }
  if (req.method === 'POST' && url.pathname === '/dev/end') {
    const { node, operator } = await json(req)
    await guards.end(node, operator, panelAudit)
    return send({ ended: guards.ended(node) })
  }
  if (req.method === 'GET' && url.pathname === '/dev/status') {
    const node = url.searchParams.get('node') ?? ''
    const holder = url.searchParams.get('holder') ?? ''
    const requests = store.prepare('SELECT id, kind, status, decided_user, until, holder, ended_at FROM guard_requests WHERE node = ? ORDER BY created_at').all(node)
    const registro = listAudit(store, { deviceId: node }).map((event) => `${event.at} ${event.source} ${event.actor} ${event.action} ${event.detail ?? ''}`)
    return send({ guard: guards.summary(node), open: guards.isOpen(node), openFor: guards.openFor(node, holder), ended: guards.ended(node), requests, registro })
  }
  res.writeHead(404).end('not found')
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://local')
  if (guardPath(req) !== null) return api.handle(req, res, url)
  const send = (body: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body, null, 2))
  try {
    await dev(req, res, url, send)
  } catch (error) {
    send({ error: error instanceof Error ? error.message : String(error) }, (error as { status?: number }).status ?? 500)
  }
}).listen(PORT, '127.0.0.1', () => console.log(`guard joint panel on http://127.0.0.1:${PORT}`))
