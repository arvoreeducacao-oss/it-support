import { randomBytes } from 'node:crypto'
import { STATUS_CODES, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { type RawData, WebSocketServer } from 'ws'
import type { Audit } from '../audit.ts'
import type { Mesh } from '../mesh.ts'
import { type Fleet, nodeIdFrom } from './fleet.ts'
import { HttpError, operatorFrom, requireProxySignature } from './http.ts'
import { type Passkeys, type SignedGrant, sessionTokenFrom } from './passkeys.ts'

export const SCREEN_PATH = '/api/screen'

const DESKTOP = '2'
const CONTROL_CHANNEL = '102938'
const RELAY_READY = new Set(['c', 'cr'])
const OPERATOR_CONTROLS = new Set(['rtt', 'pong', 'close'])
const CONSENT_DENIED = 2
const PICTURE = 3
const SCREEN_SIZE = 7
const JUMBO = 27
const MAX_FRAME_BYTES = 1 << 20
const KEY = 1
const MOUSE = 2
const CTRL_ALT_DEL = 10
const TOUCH = 15
const KEY_UNICODE = 85
const MOUSE_SCROLL_LENGTH = 12
const VIEW_ONLY_COMMANDS = new Set([5, 6, 8, 11, 12])
const BROWSER_BACKLOG_BYTES = 4 << 20
const BACKLOG_CHECK_MS = 50

export type ScreenEnd = 'operator' | 'refused' | 'unanswered' | 'device' | 'failed' | 'restart'

type Control = { ctrlChannel?: unknown; type?: unknown; msgid?: unknown; msg?: unknown }

type Pending = { data: RawData; binary: boolean }

export function controlFrom(text: string): Control | null {
  if (!text.startsWith('{')) return null
  try {
    const parsed = JSON.parse(text) as Control
    return String(parsed.ctrlChannel) === CONTROL_CHANNEL ? parsed : null
  } catch {
    return null
  }
}

export function showsScreen(frame: Buffer): boolean {
  if (frame.length < 4) return false
  let command = frame.readUInt16BE(0)
  let body = 4
  if (command === JUMBO && frame.length >= 12) {
    command = frame.readUInt16BE(8)
    body = 12
  }
  if (command === PICTURE) return true
  return command === SCREEN_SIZE && frame.length >= body + 2 && frame.readUInt16BE(body) > 0
}

export function desktopCommands(frame: Buffer): Buffer[] | null {
  const commands: Buffer[] = []
  let at = 0
  while (at < frame.length) {
    if (frame.length - at < 4) return null
    const length = frame.readUInt16BE(at + 2)
    if (length < 4 || at + length > frame.length) return null
    commands.push(frame.subarray(at, at + length))
    at += length
  }
  return commands
}

export function viewOnly(frame: Buffer): Buffer | null {
  const kept = (desktopCommands(frame) ?? []).filter((command) => VIEW_ONLY_COMMANDS.has(command.readUInt16BE(0)))
  return kept.length ? Buffer.concat(kept) : null
}

export function controlsDesktop(frame: Buffer): boolean {
  return (desktopCommands(frame) ?? []).some((command) => {
    const type = command.readUInt16BE(0)
    if (type === KEY || type === KEY_UNICODE || type === CTRL_ALT_DEL || type === TOUCH) return true
    return type === MOUSE && command.length >= 6 && (command[5] !== 0 || command.length === MOUSE_SCROLL_LENGTH)
  })
}

function bytesOf(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
}

export function operatorMayForward(text: string): boolean {
  const control = controlFrom(text)
  return control !== null && typeof control.type === 'string' && OPERATOR_CONTROLS.has(control.type)
}

export function endDetail(reason: ScreenEnd, sharedSeconds: number | null): string {
  return sharedSeconds === null ? reason : `${reason} ${sharedSeconds}`
}

export function guardSocketOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin
  if (!origin) throw new HttpError(403, 'missing origin')
  const allowed = [req.headers.host, req.headers['x-forwarded-host']].flat().filter(Boolean)
  let host: string
  try {
    host = new URL(origin).host
  } catch {
    throw new HttpError(403, 'cross-site request')
  }
  if (!allowed.includes(host)) throw new HttpError(403, 'cross-site request')
}

function refuse(socket: Duplex, error: unknown): void {
  const status = error instanceof HttpError ? error.status : 502
  const message = error instanceof Error ? error.message : 'unexpected error'
  if (!(error instanceof HttpError)) console.error(error)
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}\r\nconnection: close\r\ncontent-type: text/plain; charset=utf-8\r\ncache-control: no-store\r\n\r\n${message}`,
  )
}

const TICKET_MS = 60_000

type Ticket = { operator: string; deviceId: string; grant: SignedGrant | null; expiresAt: number }

export class ScreenTickets {
  private readonly tickets = new Map<string, Ticket>()

  constructor(private readonly now = () => Date.now()) {}

  issue(operator: string, deviceId: string, grant: SignedGrant | null): string {
    const now = this.now()
    for (const [id, ticket] of this.tickets) if (ticket.expiresAt < now) this.tickets.delete(id)
    const id = randomBytes(24).toString('base64url')
    this.tickets.set(id, { operator, deviceId, grant, expiresAt: now + TICKET_MS })
    return id
  }

  take(id: string | null, operator: string, deviceId: string): Ticket | null {
    if (!id) return null
    const ticket = this.tickets.get(id)
    this.tickets.delete(id)
    if (!ticket || ticket.operator !== operator || ticket.deviceId !== deviceId || ticket.expiresAt < this.now()) return null
    return ticket
  }
}

export class ScreenSessions {
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES })
  private readonly running = new Set<(reason: ScreenEnd) => Promise<void>>()

  constructor(
    private readonly fleet: Fleet,
    private readonly relay: Mesh | null,
    private readonly audit: Audit,
    private readonly passkeys: Pick<Passkeys, 'session' | 'config'>,
    private readonly tickets: ScreenTickets,
  ) {}

  async closeAll(): Promise<void> {
    await Promise.all([...this.running].map((end) => end('restart')))
  }

  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): Promise<void> {
    try {
      guardSocketOrigin(req)
      requireProxySignature(req, Buffer.alloc(0))
      const operator = operatorFrom(req)
      const required = this.passkeys.config.required
      if (required && !this.passkeys.session(operator.email, sessionTokenFrom(req))) throw new HttpError(401, 'passkey required')
      if (!this.relay) throw new HttpError(503, 'screen sharing is not set up on this server')
      const device = await this.fleet.get(nodeIdFrom(url.searchParams.get('device') ?? ''))
      if (!device.recognized) throw new HttpError(409, 'confirm this device before looking at its screen')
      if (!device.online) throw new HttpError(409, 'the device is offline')
      const ticket = this.tickets.take(url.searchParams.get('ticket'), operator.email, device.id)
      if (required && !ticket?.grant) throw new HttpError(403, 'confirm the screen with your passkey')
      const relay = this.relay
      this.sockets.handleUpgrade(req, socket, head, (browser) => {
        void this.run(browser, relay, operator.email, { id: device.id, name: device.name, kind: device.kind }, ticket?.grant ?? null)
      })
    } catch (error) {
      refuse(socket, error)
    }
  }

  private async run(browser: WebSocket, relay: Mesh, operator: string, device: { id: string; name: string; kind: string }, grant: SignedGrant | null): Promise<void> {
    const tunnel = randomBytes(16).toString('hex')
    const pending: Pending[] = []
    let ready = false
    let sharedAt: number | null = null
    let reason: ScreenEnd | null = null
    let finished = false
    let controlled = false

    await this.audit.record({ operator, pc: device.name, deviceId: device.id, action: 'screen session started', detail: device.kind })

    const upstream = relay.openDesktopRelay(device.id, tunnel)

    const finish = async (fallback: ScreenEnd) => {
      if (finished) return
      finished = true
      this.running.delete(finish)
      if (browser.readyState === WebSocket.OPEN) browser.close()
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.terminate()
      const shared = sharedAt === null ? null : Math.round((Date.now() - sharedAt) / 1000)
      await this.audit.record({
        operator,
        pc: device.name,
        deviceId: device.id,
        action: 'screen session ended',
        detail: endDetail(reason ?? fallback, shared),
      })
    }

    this.running.add(finish)
    const toAgent = ({ data, binary }: Pending) => upstream.send(data, { binary })

    upstream.on('open', () => {
      relay
        .relayCookie()
        .then((cookie) => relay.requestDesktop(device.id, tunnel, cookie, grant))
        .catch((error: unknown) => {
          console.error(`screen request for ${device.id} failed: ${error instanceof Error ? error.message : String(error)}`)
          void finish('failed')
        })
    })

    const holdWhileBrowserCatchesUp = () => {
      if (browser.bufferedAmount < BROWSER_BACKLOG_BYTES || upstream.isPaused) return
      upstream.pause()
      const timer = setInterval(() => {
        if (browser.readyState !== WebSocket.OPEN || browser.bufferedAmount < BROWSER_BACKLOG_BYTES / 4) {
          clearInterval(timer)
          if (upstream.readyState === WebSocket.OPEN) upstream.resume()
        }
      }, BACKLOG_CHECK_MS)
    }

    upstream.on('message', (data, binary) => {
      if (binary) {
        if (sharedAt === null && showsScreen(data as Buffer)) sharedAt = Date.now()
        if (browser.readyState === WebSocket.OPEN) browser.send(data, { binary: true })
        holdWhileBrowserCatchesUp()
        return
      }
      const text = data.toString()
      if (!ready && RELAY_READY.has(text)) {
        ready = true
        upstream.send(DESKTOP)
        for (const item of pending.splice(0)) toAgent(item)
        if (browser.readyState === WebSocket.OPEN) browser.send(text)
        return
      }
      const control = controlFrom(text)
      if (control?.type === 'console' && control.msgid === CONSENT_DENIED) {
        reason = /timeout/i.test(String(control.msg ?? '')) ? 'unanswered' : 'refused'
      }
      if (browser.readyState === WebSocket.OPEN) browser.send(text)
    })

    browser.on('message', (data, binary) => {
      if (!binary && !operatorMayForward(data.toString())) return
      if (!binary && controlFrom(data.toString())?.type === 'close') reason ??= 'operator'
      let item: Pending = { data, binary }
      if (binary && device.kind === 'phone') {
        const kept = viewOnly(bytesOf(data))
        if (!kept) return
        item = { data: kept, binary }
      } else if (binary && !controlled && controlsDesktop(bytesOf(data))) {
        controlled = true
        void this.audit.record({ operator, pc: device.name, deviceId: device.id, action: 'screen control used' })
      }
      if (ready && upstream.readyState === WebSocket.OPEN) toAgent(item)
      else if (binary) pending.push(item)
    })

    upstream.on('close', () => void finish(sharedAt === null ? 'unanswered' : 'device'))
    upstream.on('error', (error) => {
      console.error(`screen relay for ${device.id} failed: ${error.message}`)
      void finish('failed')
    })
    browser.on('close', () => {
      reason ??= 'operator'
      void finish('operator')
    })
    browser.on('error', () => void finish('operator'))
  }
}
