import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { type IncomingMessage, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import WebSocket, { WebSocketServer } from 'ws'
import { Audit, listAudit } from '../audit.ts'
import type { Device, Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { Fleet } from './fleet.ts'
import { HttpError } from './http.ts'
import type { SignedGrant } from './passkeys.ts'
import { SCREEN_PATH, ScreenSessions, ScreenTickets, controlsDesktop, guardSocketOrigin, operatorMayForward, showsScreen, viewOnly } from './screen.ts'

const PC: Device = { id: 'node//pc1', name: 'PC1', groupId: 'mesh//pcs', kind: 'pc', owner: '', online: true, system: '', ip: '' }
const STRANGER: Device = { ...PC, id: 'node//stranger', name: 'STRANGER' }
const PHONE: Device = { ...PC, id: 'node//phone1', name: 'PHONE1', kind: 'phone' }

type AgentScript = (agent: WebSocket, received: (string | Buffer)[]) => void

async function setup(script: AgentScript, options: { required?: boolean } = {}) {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'screen-test-')), 'panel.db'))
  const devices = [PC, STRANGER, PHONE]
  const fleetMesh = {
    listDevices: async () => devices,
    lastConnects: async () => ({}),
    listGroups: async () => [{ id: 'mesh//pcs', name: 'Windows PCs' }],
    systemInfo: async () => null,
  } as unknown as Mesh
  const fleet = new Fleet(fleetMesh, store)
  fleet.confirm(PC.id, null, 'NB-MARINA-01', 'op@example.com')
  fleet.confirm(PHONE.id, null, 'CEL-MARINA', 'op@example.com')

  const received: (string | Buffer)[] = []
  const agentSide = new WebSocketServer({ port: 0 })
  agentSide.on('connection', (agent) => {
    agent.on('message', (data, binary) => received.push(binary ? (data as Buffer) : data.toString()))
    script(agent, received)
  })
  const agentPort = (agentSide.address() as AddressInfo).port
  const tunnels: string[] = []
  const relay = {
    openDesktopRelay: (deviceId: string, tunnel: string) => {
      tunnels.push(`${deviceId} ${tunnel}`)
      return new WebSocket(`ws://127.0.0.1:${agentPort}`)
    },
    relayCookie: async () => 'rcookie',
    requestDesktop: async (_device: string, _tunnel: string, _cookie: string, grant: SignedGrant | null) => {
      desktopRequests.push(grant)
    },
  } as unknown as Mesh

  const desktopRequests: (SignedGrant | null)[] = []
  let signedIn = false
  const passkeys = {
    session: () => (signedIn ? { credentialId: 'cred' } : null),
    config: { origin: 'https://ti.example.com', rpId: 'ti.example.com', rpName: 'IT panel', required: options.required ?? false },
  }
  const tickets = new ScreenTickets()
  const sessions = new ScreenSessions(fleet, relay, new Audit(store, 'panel'), passkeys, tickets)
  const panel = createServer()
  panel.on('upgrade', (req, socket, head) => void sessions.upgrade(req, socket, head, new URL(req.url ?? '/', 'http://local')))
  await new Promise<void>((resolve) => panel.listen(0, '127.0.0.1', resolve))
  const port = (panel.address() as AddressInfo).port

  const open = (device: string, headers: Record<string, string> = {}, ticket?: string) =>
    new WebSocket(`ws://127.0.0.1:${port}${SCREEN_PATH}?device=${encodeURIComponent(device)}${ticket ? `&ticket=${ticket}` : ''}`, {
      headers: { origin: `http://127.0.0.1:${port}`, 'x-forwarded-email': 'lucas@example.com', ...headers },
    })

  const close = () => {
    panel.close()
    agentSide.close()
  }
  return { store, open, received, tunnels, sessions, close, tickets, desktopRequests, signIn: () => (signedIn = true) }
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(check(), 'timed out waiting')
}

const opened = (socket: WebSocket) => new Promise<void>((resolve, reject) => socket.once('open', () => resolve()).once('error', reject))

const refusal = (socket: WebSocket) =>
  new Promise<number>((resolve) => socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)).once('error', () => resolve(-1)))

test('the operator can send only keepalive and close messages as text; anything else is dropped', () => {
  assert.equal(operatorMayForward('{"ctrlChannel":"102938","type":"rtt","time":1}'), true)
  assert.equal(operatorMayForward('{"ctrlChannel":102938,"type":"close"}'), true)
  assert.equal(operatorMayForward('{"ctrlChannel":"102938","type":"webrtc0"}'), false)
  assert.equal(operatorMayForward('{"ctrlChannel":"102938","type":"options","file":"x"}'), false)
  assert.equal(operatorMayForward('1'), false)
  assert.equal(operatorMayForward('5'), false)
})

test('only a picture or a real screen size counts as screen time', () => {
  assert.equal(showsScreen(Buffer.from([0, 7, 0, 8, 7, 128, 4, 56])), true)
  assert.equal(showsScreen(Buffer.from([0, 7, 0, 8, 0, 0, 0, 0])), false)
  assert.equal(showsScreen(Buffer.from([0, 3, 0, 9, 0, 0, 0, 0, 255])), true)
  assert.equal(showsScreen(Buffer.from([0, 27, 0, 8, 0, 0, 0, 20, 0, 7, 0, 8, 7, 128])), true)
  assert.equal(showsScreen(Buffer.from([0, 14, 0, 4])), false)
})

test('a screen socket opened from another site is refused', () => {
  const req = (headers: Record<string, string>) => ({ headers: { host: 'it.example.com', ...headers } }) as unknown as IncomingMessage
  assert.throws(() => guardSocketOrigin(req({})), (error: HttpError) => error.status === 403)
  assert.throws(() => guardSocketOrigin(req({ origin: 'https://evil.example' })), /cross-site/)
  assert.doesNotThrow(() => guardSocketOrigin(req({ origin: 'https://it.example.com' })))
})

test('the agent always gets the desktop protocol, and the Registro keeps who looked, at what and for how long', async () => {
  const env = await setup((agent) => {
    agent.send('c')
    agent.on('message', (data, binary) => {
      if (!binary && data.toString() === '2') {
        agent.send('{"ctrlChannel":"102938","type":"console","msg":"Waiting for user to grant access...","msgid":1}')
        agent.send('{"ctrlChannel":"102938","type":"console","msg":null,"msgid":0}')
        agent.send(Buffer.from([0, 7, 0, 8, 7, 128, 4, 56]), { binary: true })
      }
    })
  })
  const browser = env.open('pc1')
  const frames: (string | Buffer)[] = []
  browser.on('message', (data, binary) => frames.push(binary ? (data as Buffer) : data.toString()))
  await opened(browser)
  await until(() => frames.some((frame) => Buffer.isBuffer(frame)))
  browser.send('5')
  browser.send('{"ctrlChannel":"102938","type":"webrtc0"}')
  browser.send(Buffer.from([0, 2, 0, 10, 0, 2, 0, 10, 0, 20]), { binary: true })
  await until(() => env.received.some((frame) => Buffer.isBuffer(frame)))
  browser.close()
  await until(() => listAudit(env.store).length === 3)

  assert.equal(env.received[0], '2')
  assert.ok(!env.received.includes('5'))
  assert.ok(!env.received.some((frame) => typeof frame === 'string' && frame.includes('webrtc')))
  assert.equal(frames[0], 'c')
  assert.match(env.tunnels[0], /^node\/\/pc1 [0-9a-f]{32}$/)
  const [ended, control, started] = listAudit(env.store)
  assert.deepEqual([started.action, started.actor, started.deviceId, started.deviceName], ['screen session started', 'lucas@example.com', 'node//pc1', 'NB-MARINA-01'])
  assert.deepEqual([control.action, control.actor, control.deviceId], ['screen control used', 'lucas@example.com', 'node//pc1'])
  assert.equal(ended.action, 'screen session ended')
  assert.match(ended.detail ?? '', /^operator \d+$/)
  env.close()
})

test('a refusal on the device ends the session and is recorded as refused', async () => {
  const env = await setup((agent) => {
    agent.send('c')
    agent.on('message', (data) => {
      if (data.toString() !== '2') return
      agent.send('{"ctrlChannel":"102938","type":"console","msg":"Denied","msgid":2}')
      agent.close()
    })
  })
  const browser = env.open('pc1')
  const closed = new Promise<void>((resolve) => browser.once('close', () => resolve()))
  await closed
  await until(() => listAudit(env.store).length === 2)
  assert.equal(listAudit(env.store)[0].detail, 'refused')
  env.close()
})

test('a session still open when the panel restarts is closed in the Registro', async () => {
  const env = await setup((agent) => {
    agent.send('c')
    agent.on('message', (data) => {
      if (data.toString() === '2') agent.send(Buffer.from([0, 7, 0, 8, 7, 128, 4, 56]), { binary: true })
    })
  })
  const browser = env.open('pc1')
  await new Promise<void>((resolve) => browser.once('message', (_data, binary) => binary && resolve()).on('message', (_data, binary) => binary && resolve()))
  await env.sessions.closeAll()
  const [ended] = listAudit(env.store)
  assert.equal(ended.action, 'screen session ended')
  assert.match(ended.detail ?? '', /^restart \d+$/)
  env.close()
})

test('nobody looks at the screen of an unconfirmed device, or without signing in', async () => {
  const env = await setup(() => {})
  assert.equal(await refusal(env.open('stranger')), 409)
  assert.equal(await refusal(env.open('unknown')), 404)
  const previous = process.env.PANEL_DEV_OPERATOR
  delete process.env.PANEL_DEV_OPERATOR
  assert.equal(await refusal(env.open('pc1', { 'x-forwarded-email': '' })), 401)
  if (previous !== undefined) process.env.PANEL_DEV_OPERATOR = previous
  assert.equal(listAudit(env.store).length, 0)
  env.close()
})


test('with passkeys required, the screen opens only with a passkey session and a signed ticket for that device, once', async () => {
  const grant: SignedGrant = { grant: '{}', credentialId: 'cred', authenticatorData: 'a', clientDataJSON: 'c', signature: 's' }
  const env = await setup(() => {}, { required: true })
  assert.equal(await refusal(env.open('pc1')), 401)
  env.signIn()
  assert.equal(await refusal(env.open('pc1')), 403)
  assert.equal(await refusal(env.open('pc1', {}, env.tickets.issue('lucas@example.com', STRANGER.id, grant))), 403)
  assert.equal(await refusal(env.open('pc1', {}, env.tickets.issue('other@example.com', PC.id, grant))), 403)
  assert.equal(await refusal(env.open('pc1', {}, env.tickets.issue('lucas@example.com', PC.id, null))), 403)
  const ticket = env.tickets.issue('lucas@example.com', PC.id, grant)
  const socket = env.open('pc1', {}, ticket)
  await opened(socket)
  await until(() => env.desktopRequests.length === 1)
  assert.deepEqual(env.desktopRequests[0], grant)
  assert.equal(await refusal(env.open('pc1', {}, ticket)), 403)
  socket.close()
  env.close()
})

test('keyboard, clicks, scroll and touch count as control; a bare mouse move does not', () => {
  const key = Buffer.from([0, 1, 0, 6, 0, 0x41])
  const click = Buffer.from([0, 2, 0, 10, 0, 2, 0, 10, 0, 20])
  const move = Buffer.from([0, 2, 0, 10, 0, 0, 0, 10, 0, 20])
  const scroll = Buffer.from([0, 2, 0, 12, 0, 0, 0, 10, 0, 20, 0, 120])
  const refresh = Buffer.from([0, 6, 0, 4])
  assert.equal(controlsDesktop(key), true)
  assert.equal(controlsDesktop(click), true)
  assert.equal(controlsDesktop(scroll), true)
  assert.equal(controlsDesktop(Buffer.from([0, 15, 0, 5, 2])), true)
  assert.equal(controlsDesktop(move), false)
  assert.equal(controlsDesktop(refresh), false)
  assert.equal(controlsDesktop(Buffer.concat([refresh, key])), true)
})

test('on a phone only the view commands survive, even when an input hides behind one in the same frame', () => {
  const refresh = Buffer.from([0, 6, 0, 4])
  const compression = Buffer.from([0, 5, 0, 10, 1, 50, 0, 0, 0, 100])
  const key = Buffer.from([0, 85, 0, 7, 0, 0, 0x41])
  const lock = Buffer.from([0, 87, 0, 5, 1])
  assert.deepEqual(viewOnly(Buffer.concat([refresh, key])), refresh)
  assert.deepEqual(viewOnly(Buffer.concat([compression, refresh])), Buffer.concat([compression, refresh]))
  assert.equal(viewOnly(key), null)
  assert.equal(viewOnly(lock), null)
  assert.equal(viewOnly(Buffer.from([0, 6, 0, 40])), null)
})

test('the phone never receives keyboard or mouse from the panel, and nothing is logged as control', async () => {
  const env = await setup((agent) => {
    agent.send('c')
    agent.on('message', (data, binary) => {
      if (!binary && data.toString() === '2') agent.send(Buffer.from([0, 7, 0, 8, 4, 56, 7, 128]), { binary: true })
    })
  })
  const browser = env.open('phone1')
  const frames: (string | Buffer)[] = []
  browser.on('message', (data, binary) => frames.push(binary ? (data as Buffer) : data.toString()))
  await opened(browser)
  await until(() => frames.some((frame) => Buffer.isBuffer(frame)))
  browser.send(Buffer.from([0, 2, 0, 10, 0, 2, 0, 10, 0, 20]), { binary: true })
  browser.send(Buffer.from([0, 1, 0, 6, 0, 0x41]), { binary: true })
  browser.send(Buffer.from([0, 6, 0, 4]), { binary: true })
  await until(() => env.received.some((frame) => Buffer.isBuffer(frame)))
  await new Promise((resolve) => setTimeout(resolve, 50))
  browser.close()
  await until(() => listAudit(env.store).length === 2)

  assert.deepEqual(
    env.received.filter((frame) => Buffer.isBuffer(frame)),
    [Buffer.from([0, 6, 0, 4])],
  )
  assert.ok(!listAudit(env.store).some((event) => event.action === 'screen control used'))
  env.close()
})

test('with the proxy key set, a screen socket that skips the login proxy is refused before any relay opens', async () => {
  const previous = process.env.PANEL_PROXY_SIGNATURE_KEY
  process.env.PANEL_PROXY_SIGNATURE_KEY = 'sha256:chave-local-de-teste'
  try {
    const env = await setup(() => undefined)
    const status = await refusal(env.open('pc1', { 'x-forwarded-email': 'mallory@example.com' }))
    assert.equal(status, 401)
    assert.deepEqual(env.tunnels, [])
    env.close()
  } finally {
    if (previous === undefined) delete process.env.PANEL_PROXY_SIGNATURE_KEY
    else process.env.PANEL_PROXY_SIGNATURE_KEY = previous
  }
})
