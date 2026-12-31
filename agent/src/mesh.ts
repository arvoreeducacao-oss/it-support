import WebSocket from 'ws'
import type { KeyGate, SignedGrant, TrustedKey } from './api/passkeys.ts'

export type DeviceKind = 'pc' | 'phone' | 'mac' | 'linux'

export type Device = {
  id: string
  name: string
  groupId: string
  kind: DeviceKind
  owner: string
  online: boolean
  system: string
  ip: string
}

type MeshNode = {
  _id: string
  name: string
  desc?: string
  tags?: string[]
  conn?: number
  osdesc?: string
  ip?: string
  agent?: { id?: number; core?: string }
}

type Reply = Record<string, unknown> & { action: string; responseid?: string; tag?: unknown; result?: unknown }

export type Invite = { groupId: string; url: string }

export type SystemInfo = Record<string, unknown> & { hardware?: Record<string, unknown> }

type Waiter = {
  resolve: (reply: Reply) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

type PhoneWaiter = {
  resolve: (output: string) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

type CommandWaiter = {
  resolve: (output: string) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  buffer: string
  endMark: string
}

const AGENT_CONNECTED = 1
const ANDROID_AGENT = 14
const MACOS_AGENTS = new Set([11, 16, 29, 10005])
const LINUX_AGENTS = new Set([5, 6, 19, 20, 24, 25, 26, 27, 32, 45])

type ShellSystem = 'windows' | 'mac' | 'linux'

function kindOf(node: MeshNode): DeviceKind {
  if (node.agent?.id === ANDROID_AGENT) return 'phone'
  if ((node.agent?.id !== undefined && MACOS_AGENTS.has(node.agent.id)) || /mac ?os|darwin|apple/i.test(node.osdesc ?? '')) return 'mac'
  if (node.agent?.id !== undefined && LINUX_AGENTS.has(node.agent.id)) return 'linux'
  return 'pc'
}
export type DeviceCommandOptions = { timeoutMs?: number; grant?: SignedGrant | null }

function signedBy(grant: SignedGrant | null): { grant?: SignedGrant } {
  return grant ? { grant } : {}
}

const GATE_REFUSAL = 'Refused by the signed gate'
const GATE_KEY_UNKNOWN = 'the key is not trusted'
const GROUP_ALREADY_RIGHT = 'Device already in correct group'
const DESKTOP_PROTOCOL = 2
const AGENT_BUSY = "Run commands can't execute, already busy."

export class Mesh implements KeyGate {
  private socket?: WebSocket
  private connecting?: Promise<WebSocket>
  private waiters = new Map<string, Waiter>()
  private actionWaiters = new Map<string, Waiter>()
  private commandWaiters = new Map<string, CommandWaiter>()
  private phoneWaiters = new Map<string, PhoneWaiter>()
  private deviceCommands = new Map<string, string>()
  private queueByPc = new Map<string, Promise<unknown>>()
  private sequence = 0
  private agentCertHash?: string
  private webSession?: Promise<string>

  constructor(
    private readonly url: string,
    private readonly user: string,
    private readonly password: string,
    private readonly panelUrl = (process.env.PANEL_URL ?? `http://localhost:${process.env.PORT ?? 8080}`).replace(/\/+$/, ''),
  ) {}

  async listDevices(): Promise<Device[]> {
    const reply = await this.request({ action: 'nodes' }, 20_000)
    const groups = (reply.nodes ?? {}) as Record<string, MeshNode[]>
    return Object.entries(groups).flatMap(([groupId, nodes]) =>
      nodes.map((node) => ({
        id: node._id,
        name: node.name,
        groupId,
        kind: kindOf(node),
        owner: [node.desc, ...(node.tags ?? [])].filter(Boolean).join(' · '),
        online: ((node.conn ?? 0) & AGENT_CONNECTED) === AGENT_CONNECTED,
        system: node.osdesc ?? node.agent?.core ?? '',
        ip: node.ip ?? '',
      })),
    )
  }

  async listGroups(): Promise<{ id: string; name: string }[]> {
    const reply = await this.request({ action: 'meshes' }, 20_000)
    return ((reply.meshes ?? []) as { _id: string; name: string }[]).map((group) => ({ id: group._id, name: group.name }))
  }

  async lastConnects(): Promise<Record<string, number>> {
    const reply = await this.request({ action: 'lastconnects' }, 20_000)
    return (reply.lastconnects ?? {}) as Record<string, number>
  }

  async systemInfo(deviceId: string): Promise<SystemInfo | null> {
    const reply = await this.request({ action: 'getsysinfo', nodeid: deviceId }, 20_000)
    return reply.noinfo ? null : (reply as SystemInfo)
  }

  async inviteLink(groupName: string, hours: number): Promise<Invite> {
    const reply = await this.request({ action: 'createInviteLink', meshname: groupName, expire: hours, flags: 0 }, 20_000)
    if (typeof reply.url !== 'string' || typeof reply.meshid !== 'string') {
      throw new Error(`the support server did not create the invite (${String(reply.result ?? 'no reason')})`)
    }
    return { groupId: reply.meshid, url: reply.url }
  }

  async trustKey(key: TrustedKey, approval: SignedGrant): Promise<void> {
    const reply = await this.request({ action: 'signedgate', op: 'addkey', key, grant: approval }, 20_000)
    if (reply.result !== 'ok') throw new Error(`the support server did not accept the passkey (${String(reply.result ?? 'no reason')})`)
  }

  async distrustKey(credentialId: string, revocation: SignedGrant): Promise<void> {
    const reply = await this.request({ action: 'signedgate', op: 'revoke', credentialId, grant: revocation }, 20_000)
    if (reply.result !== 'ok' && reply.result !== GATE_KEY_UNKNOWN) {
      throw new Error(`the support server did not drop the passkey (${String(reply.result ?? 'no reason')})`)
    }
  }

  async moveGuardGroup(deviceId: string, system: 'mac' | 'windows' | 'linux', grant: SignedGrant | null): Promise<void> {
    const reply = await this.request({ action: 'signedgate', op: 'guard', nodeid: deviceId, system, ...signedBy(grant) }, 20_000)
    if (reply.result !== 'ok' && reply.result !== GROUP_ALREADY_RIGHT) {
      throw new Error(`the support server did not move the device to its group (${String(reply.result ?? 'no reason')})`)
    }
  }

  async agentCertificateHash(): Promise<string> {
    await this.connect()
    if (!this.agentCertHash) throw new Error('the support server did not send its agent certificate')
    return this.agentCertHash
  }

  async runPowershell(pcId: string, script: string, { timeoutMs = 90_000, grant = null }: DeviceCommandOptions = {}): Promise<string> {
    return this.enqueue(pcId, () => this.runOnce(pcId, script, timeoutMs, 'windows', grant))
  }

  async runShell(macId: string, script: string, { timeoutMs = 90_000, grant = null }: DeviceCommandOptions = {}): Promise<string> {
    return this.enqueue(macId, () => this.runOnce(macId, script, timeoutMs, 'mac', grant))
  }

  async runLinuxShell(linuxId: string, script: string, { timeoutMs = 90_000, grant = null }: DeviceCommandOptions = {}): Promise<string> {
    return this.enqueue(linuxId, () => this.runOnce(linuxId, script, timeoutMs, 'linux', grant))
  }

  async runOnPhone(phoneId: string, command: string, { timeoutMs = 45_000, grant = null }: DeviceCommandOptions = {}): Promise<string> {
    return this.enqueue(phoneId, () => this.phoneOnce(phoneId, command, timeoutMs, grant))
  }

  async notifyOnScreen(pcId: string, title: string, message: string, grant: SignedGrant | null = null): Promise<void> {
    await this.request({ action: 'toast', nodeids: [pcId], title, msg: message, ...signedBy(grant) }, 15_000)
  }

  async download(link: string): Promise<Response> {
    const first = await fetch(link, { headers: { cookie: await this.signedIn() }, redirect: 'manual' })
    if (first.status !== 401) return first
    this.webSession = undefined
    return fetch(link, { headers: { cookie: await this.signedIn() }, redirect: 'manual' })
  }

  private signedIn(): Promise<string> {
    this.webSession ??= this.webLogin().catch((error: unknown) => {
      this.webSession = undefined
      throw error
    })
    return this.webSession
  }

  private async webLogin(): Promise<string> {
    const response = await fetch(`${this.url}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'login', username: this.user, password: this.password }),
      redirect: 'manual',
    })
    const session = response.headers
      .getSetCookie()
      .map((line) => line.split(';')[0].trim())
      .filter((pair) => /^xid(\.sig)?=./.test(pair))
    if (!session.some((pair) => pair.startsWith('xid='))) throw new Error(`the support server refused the panel's web login (${response.status})`)
    return session.join('; ')
  }

  async relayCookie(): Promise<string> {
    const reply = await this.requestAction({ action: 'authcookie' }, 'authcookie', 15_000)
    if (typeof reply.rcookie !== 'string') throw new Error('the support server did not hand out a relay cookie')
    return reply.rcookie
  }

  async requestDesktop(deviceId: string, tunnelId: string, relayCookie: string, grant: SignedGrant | null = null): Promise<void> {
    const value = `*/meshrelay.ashx?p=${DESKTOP_PROTOCOL}&nodeid=${deviceId}&id=${tunnelId}&rauth=${relayCookie}`
    const reply = await this.request({ action: 'msg', type: 'tunnel', nodeid: deviceId, value, usage: DESKTOP_PROTOCOL, ...signedBy(grant) }, 15_000)
    if (reply.result !== 'OK') throw new Error(`the device did not take the screen request (${String(reply.result ?? 'no reason')})`)
  }

  openDesktopRelay(deviceId: string, tunnelId: string): WebSocket {
    const query = new URLSearchParams({ browser: '1', p: String(DESKTOP_PROTOCOL), nodeid: deviceId, id: tunnelId })
    return new WebSocket(`${this.url.replace(/^http/, 'ws')}/meshrelay.ashx?${query}`, { headers: this.authHeaders() })
  }

  screenLink(pcId: string): string {
    const shortId = pcId.split('/').pop() ?? pcId
    return `${this.panelUrl}/devices/${encodeURIComponent(shortId)}/screen`
  }

  close(): void {
    this.socket?.close()
  }

  private enqueue<T>(deviceId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queueByPc.get(deviceId) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(task)
    this.queueByPc.set(
      deviceId,
      current.catch(() => {}),
    )
    return current
  }

  private async phoneOnce(phoneId: string, command: string, timeoutMs: number, grant: SignedGrant | null): Promise<string> {
    const socket = await this.connect()
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.phoneWaiters.delete(phoneId)
        reject(new Error(`the phone did not answer within ${Math.round(timeoutMs / 1000)} s; the support app may be closed`))
      }, timeoutMs)
      this.phoneWaiters.set(phoneId, { resolve, reject, timer })
      this.sendToDevice(socket, phoneId, { action: 'msg', type: 'console', nodeid: phoneId, value: command, ...signedBy(grant) })
    })
  }

  private async runOnce(pcId: string, script: string, timeoutMs: number, system: ShellSystem, grant: SignedGrant | null): Promise<string> {
    const socket = await this.connect()
    const endMark = `<<<SUPPORT-END-${++this.sequence}>>>`
    const cmds =
      system === 'mac'
        ? this.withShellTimeout(script, timeoutMs, endMark)
        : system === 'linux'
          ? this.withLinuxTimeout(script, timeoutMs, endMark)
          : `${this.withTimeout(script, timeoutMs)}\n"${endMark}"`
    for (let attempt = 0; attempt < 6; attempt++) {
      const output = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.commandWaiters.delete(pcId)
          reject(new Error(`the PC did not answer within ${Math.round(timeoutMs / 1000)} s`))
        }, timeoutMs)
        this.commandWaiters.set(pcId, { resolve, reject, timer, buffer: '', endMark })
        this.sendToDevice(socket, pcId, { action: 'runcommands', nodeids: [pcId], type: system === 'windows' ? 2 : 3, cmds, runAsUser: 0, reply: true, ...signedBy(grant) })
      })
      if (output.trim() === AGENT_BUSY) {
        await new Promise((r) => setTimeout(r, 3_000))
        continue
      }
      return output
    }
    throw new Error('the PC stayed busy with another command for too long; try again in a moment')
  }

  private withTimeout(script: string, timeoutMs: number): string {
    const seconds = Math.max(5, Math.floor((timeoutMs - 10_000) / 1000))
    const b64 = Buffer.from(script, 'utf16le').toString('base64')
    return [
      `$code = [ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${b64}')))`,
      '$task = Start-Job -ScriptBlock $code',
      `if (Wait-Job $task -Timeout ${seconds}) { Receive-Job $task } else { Stop-Job $task; "[command ran longer than ${seconds}s and was stopped]" }`,
      'Remove-Job $task -Force -ErrorAction SilentlyContinue | Out-Null',
    ].join('\n')
  }

  private withShellTimeout(script: string, timeoutMs: number, endMark: string): string {
    const seconds = Math.max(5, Math.floor((timeoutMs - 10_000) / 1000))
    const b64 = Buffer.from(script, 'utf8').toString('base64')
    const watchdog =
      '$p = fork; if (!$p) { setpgrp(0, 0); exec "/bin/zsh", "-c", $ARGV[1] } ' +
      '$SIG{ALRM} = sub { kill "KILL", -$p; print "\\n[command ran longer than $ARGV[0]s and was stopped]\\n"; exit 124 }; ' +
      'alarm $ARGV[0]; waitpid($p, 0)'
    return [
      `support_out=$(/usr/bin/perl -e '${watchdog}' ${seconds} "$(printf %s ${b64} | /usr/bin/base64 -D)" 2>&1)`,
      `printf '%s\\n%s\\n' "$support_out" '${endMark}'`,
    ].join('\n')
  }

  private withLinuxTimeout(script: string, timeoutMs: number, endMark: string): string {
    const seconds = Math.max(5, Math.floor((timeoutMs - 10_000) / 1000))
    const b64 = Buffer.from(script, 'utf8').toString('base64')
    return [
      'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH',
      'support_sh=sh; command -v bash >/dev/null 2>&1 && support_sh=bash',
      `support_limit=; command -v timeout >/dev/null 2>&1 && support_limit="timeout -s KILL ${seconds}"`,
      `support_out=$($support_limit "$support_sh" -c "$(printf %s ${b64} | base64 -d)" 2>&1 </dev/null); support_code=$?`,
      `if [ "$support_code" = 137 ]; then support_out=$(printf '%s\\n[command ran longer than ${seconds}s and was stopped]' "$support_out"); fi`,
      `printf '%s\\n%s\\n' "$support_out" '${endMark}'`,
    ].join('\n')
  }

  private request(command: Record<string, unknown>, timeoutMs: number): Promise<Reply> {
    return this.connect().then(
      (socket) =>
        new Promise<Reply>((resolve, reject) => {
          const responseid = `support-${++this.sequence}`
          const timer = setTimeout(() => {
            this.waiters.delete(responseid)
            reject(new Error(`the server did not answer within ${Math.round(timeoutMs / 1000)} s`))
          }, timeoutMs)
          this.waiters.set(responseid, { resolve, reject, timer })
          socket.send(JSON.stringify({ ...command, responseid, tag: responseid }))
        }),
    )
  }

  private requestAction(command: Record<string, unknown>, action: string, timeoutMs: number): Promise<Reply> {
    return this.connect().then(
      (socket) =>
        new Promise<Reply>((resolve, reject) => {
          if (this.actionWaiters.has(action)) {
            reject(new Error(`another ${action} request is still waiting`))
            return
          }
          const timer = setTimeout(() => {
            this.actionWaiters.delete(action)
            reject(new Error(`the server did not answer within ${Math.round(timeoutMs / 1000)} s`))
          }, timeoutMs)
          this.actionWaiters.set(action, { resolve, reject, timer })
          socket.send(JSON.stringify(command))
        }),
    )
  }

  private authHeaders(): Record<string, string> {
    return { 'x-meshauth': `${Buffer.from(this.user).toString('base64')},${Buffer.from(this.password).toString('base64')}` }
  }

  private connect(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket)
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined
    })
    return this.connecting
  }

  private open(): Promise<WebSocket> {
    const address = `${this.url.replace(/^http/, 'ws')}/control.ashx`
    const socket = new WebSocket(address, { headers: this.authHeaders() })

    return new Promise((resolve, reject) => {
      socket.on('message', (raw) => {
        const reply = JSON.parse(raw.toString()) as Reply
        if (reply.action === 'serverinfo') {
          const info = reply.serverinfo as { agentCertHash?: string } | undefined
          this.agentCertHash = info?.agentCertHash
          return
        }
        if (reply.action === 'userinfo') {
          this.socket = socket
          resolve(socket)
          return
        }
        if (reply.action === 'close') {
          reject(new Error(`the support server refused the login (${String(reply.cause ?? 'no reason')})`))
          return
        }
        if (reply.action === 'msg' && reply.type === 'console') {
          this.deliverConsole(reply)
          return
        }
        this.deliver(reply)
      })
      socket.on('error', reject)
      socket.on('close', () => {
        this.socket = undefined
        const broken = new Error('the connection to the support server dropped')
        for (const waiting of [this.waiters, this.actionWaiters]) {
          for (const [id, waiter] of waiting) {
            clearTimeout(waiter.timer)
            waiter.reject(broken)
            waiting.delete(id)
          }
        }
        for (const [id, waiter] of this.commandWaiters) {
          clearTimeout(waiter.timer)
          waiter.reject(broken)
          this.commandWaiters.delete(id)
        }
        for (const [id, waiter] of this.phoneWaiters) {
          clearTimeout(waiter.timer)
          waiter.reject(broken)
          this.phoneWaiters.delete(id)
        }
        this.deviceCommands.clear()
      })
    })
  }

  private sendToDevice(socket: Pick<WebSocket, 'send'>, deviceId: string, command: Record<string, unknown>): void {
    const responseid = `device-${++this.sequence}`
    this.deviceCommands.set(responseid, deviceId)
    socket.send(JSON.stringify({ ...command, responseid }))
  }

  private refuseDeviceCommand(deviceId: string, result: string): void {
    const waiter = this.phoneWaiters.get(deviceId) ?? this.commandWaiters.get(deviceId)
    if (!waiter) return
    clearTimeout(waiter.timer)
    this.phoneWaiters.delete(deviceId)
    this.commandWaiters.delete(deviceId)
    waiter.reject(new Error(`the support server refused this command (${result.slice(GATE_REFUSAL.length).replace(/^:\s*/, '') || 'no reason'}); it needs an operator's passkey`))
  }

  private deliver(reply: Reply): void {
    const deviceId = typeof reply.responseid === 'string' ? this.deviceCommands.get(reply.responseid) : undefined
    if (deviceId !== undefined) {
      this.deviceCommands.delete(reply.responseid!)
      if (typeof reply.result === 'string' && reply.result.startsWith(GATE_REFUSAL)) this.refuseDeviceCommand(deviceId, reply.result)
      return
    }
    const id = reply.responseid ?? (typeof reply.tag === 'string' ? reply.tag : undefined)
    const waiting = id ? this.waiters : this.actionWaiters
    const key = id ?? reply.action
    const waiter = waiting.get(key)
    if (!waiter) return
    clearTimeout(waiter.timer)
    waiting.delete(key)
    waiter.resolve(reply)
  }

  private deliverConsole(reply: Reply): void {
    const pcId = typeof reply.nodeid === 'string' ? reply.nodeid : ''
    const phoneWaiter = this.phoneWaiters.get(pcId)
    if (phoneWaiter) {
      clearTimeout(phoneWaiter.timer)
      this.phoneWaiters.delete(pcId)
      phoneWaiter.resolve(typeof reply.value === 'string' ? reply.value : '')
      return
    }
    const waiter = this.commandWaiters.get(pcId)
    if (!waiter) return
    const chunk = typeof reply.value === 'string' ? reply.value : ''
    if (chunk.trim() === AGENT_BUSY) {
      clearTimeout(waiter.timer)
      this.commandWaiters.delete(pcId)
      waiter.resolve(AGENT_BUSY)
      return
    }
    waiter.buffer += chunk
    if (waiter.buffer.includes(waiter.endMark)) {
      clearTimeout(waiter.timer)
      this.commandWaiters.delete(pcId)
      const clean = waiter.buffer.slice(0, waiter.buffer.indexOf(waiter.endMark)).replace(/\s+$/, '')
      waiter.resolve(clean)
    }
  }
}
