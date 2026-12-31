export type PritunlConfig = {
  url: string
  username: string
  password: string
  newProfileOrg?: string
  fetch?: typeof fetch
}

export type VpnProfile = {
  orgId: string
  orgName: string
  id: string
  name: string
  email: string | null
  disabled: boolean
  connected: boolean
  hasPin: boolean
  servers: string[]
}

export type NewProfile = { profile: VpnProfile; created: boolean }

export type ProfileFile = { filename: string; data: Uint8Array }

export type ProfileKit = { files: ProfileFile[]; otpUri: string }

export type VpnServer = { name: string; online: boolean; usersOnline: number }

export type LogEntry = { at: string; message: string; fields: Record<string, string> }

export type OutputLine = { at: string; text: string }

export type Attempt = { at: string; outcome: 'accepted' | 'refused' | 'unclear'; reason?: string }

export type ConnectionEvent = { at: string; event: 'connected' | 'disconnected' | 'dropped' }

export type VpnActivity = { since: string | null; attempts: Attempt[]; events: ConnectionEvent[] }

type RawUser = {
  id: string
  name: string
  email?: string | null
  disabled?: boolean
  status?: boolean
  pin?: boolean
  servers?: { name: string; status?: boolean }[]
}

const SESSION_MS = 10 * 60_000
const USERS_MS = 2 * 60_000
const ATTEMPT_WINDOW_S = 5
const TAR_BLOCK = 512
const OTP_ISSUER = 'Pritunl'

const LOG_HEADER = /^\[[^\]]*\]\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})[,.]\d+\]\[\w+\] (.*)$/
const LOG_FIELD = /^\s+(\w+)\s*=\s*(.*)$/
const OUTPUT_LINE = /^\[[^\]]*\] (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (.*)$/
const AUTH_FAILED = /ERROR User auth failed "([^"]*)"/

function seconds(at: string): number {
  return Date.parse(`${at.replace(' ', 'T')}Z`) / 1000
}

function unquote(value: string): string {
  const trimmed = value.trim()
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed
}

export function parseSystemLog(lines: string[]): LogEntry[] {
  const entries: LogEntry[] = []
  for (const line of lines) {
    const header = LOG_HEADER.exec(line)
    if (header) {
      entries.push({ at: header[1], message: header[2].trim(), fields: {} })
      continue
    }
    const field = LOG_FIELD.exec(line)
    const last = entries.at(-1)
    if (field && last) last.fields[field[1]] = unquote(field[2])
  }
  return entries
}

export function parseServerOutput(lines: string[]): OutputLine[] {
  return lines.flatMap((line) => {
    const match = OUTPUT_LINE.exec(line)
    return match ? [{ at: match[1], text: match[2] }] : []
  })
}

export function attemptsFor(userName: string, log: LogEntry[], output: OutputLine[]): Attempt[] {
  const wanted = userName.trim().toLowerCase()
  const starts = log.filter((entry) => entry.message === 'Authenticating user')
  const failures = output.flatMap((line) => {
    const failed = AUTH_FAILED.exec(line.text)
    return failed ? [{ at: seconds(line.at), reason: failed[1] }] : []
  })
  const attempts: Attempt[] = []
  for (const entry of log) {
    const who = entry.fields.user_name?.toLowerCase()
    if (who !== wanted) continue
    if (entry.message === 'Client authentication cached, skipping password') {
      attempts.push({ at: entry.at, outcome: 'accepted' })
      continue
    }
    if (entry.message !== 'Authenticating user') continue
    const from = seconds(entry.at)
    const failure = failures.find((item) => item.at >= from && item.at <= from + ATTEMPT_WINDOW_S)
    if (!failure) {
      attempts.push({ at: entry.at, outcome: 'accepted' })
      continue
    }
    const crowded = starts.some((other) => other !== entry && other.fields.user_name?.toLowerCase() !== wanted && Math.abs(seconds(other.at) - from) <= ATTEMPT_WINDOW_S)
    attempts.push({ at: entry.at, outcome: crowded ? 'unclear' : 'refused', reason: failure.reason })
  }
  return attempts
}

export function connectionEventsFor(userId: string, output: OutputLine[]): ConnectionEvent[] {
  const events: ConnectionEvent[] = []
  for (const line of output) {
    if (line.text === `User connected user_id=${userId}`) events.push({ at: line.at, event: 'connected' })
    else if (line.text === `User disconnected user_id=${userId}`) events.push({ at: line.at, event: 'disconnected' })
    else if (line.text.includes(`[${userId}] Inactivity timeout`)) events.push({ at: line.at, event: 'dropped' })
  }
  return events
}

export class Pritunl {
  private cookie = ''
  private csrf: string | null = null
  private loggedInAt = 0
  private users: { at: number; list: VpnProfile[] } | null = null
  private readonly creating = new Map<string, Promise<NewProfile>>()
  private readonly base: string
  private readonly http: typeof fetch

  constructor(private readonly config: PritunlConfig) {
    this.base = config.url.replace(/\/+$/, '')
    this.http = config.fetch ?? fetch
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' }
    if (this.cookie) headers.Cookie = this.cookie
    if (this.csrf) headers['Csrf-Token'] = this.csrf
    return headers
  }

  private keepCookie(response: Response): void {
    const cookies = response.headers.getSetCookie?.() ?? []
    if (cookies.length) this.cookie = cookies.map((cookie) => cookie.split(';')[0]).join('; ')
  }

  private async login(): Promise<void> {
    this.cookie = ''
    this.csrf = null
    const session = await this.http(`${this.base}/auth/session`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ username: this.config.username, password: this.config.password }),
    })
    if (!session.ok) throw new Error(`VPN admin login failed (${session.status})`)
    this.keepCookie(session)
    await session.text()
    const state = await this.http(`${this.base}/state`, { headers: this.headers() })
    if (!state.ok) throw new Error(`VPN admin state failed (${state.status})`)
    this.keepCookie(state)
    this.csrf = ((await state.json()) as { csrf_token: string }).csrf_token
    this.loggedInAt = Date.now()
  }

  private async get<T>(path: string): Promise<T> {
    return this.call<T>('GET', path)
  }

  private async call<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, retry = true): Promise<T> {
    if (!this.csrf || Date.now() - this.loggedInAt > SESSION_MS) await this.login()
    const response = await this.http(`${this.base}${path}`, { method, headers: this.headers(), body: body === undefined ? undefined : JSON.stringify(body) })
    if (response.status === 401 && retry) {
      this.csrf = null
      return this.call(method, path, body, false)
    }
    if (!response.ok) throw new Error(`VPN admin ${path.split('/')[1]} failed (${response.status})`)
    this.keepCookie(response)
    return (await response.json()) as T
  }

  async profiles(): Promise<VpnProfile[]> {
    if (this.users && Date.now() - this.users.at < USERS_MS) return this.users.list
    const orgs = await this.get<{ id: string; name: string }[]>('/organization')
    const list: VpnProfile[] = []
    for (const org of orgs) {
      let page = 0
      let pages = 1
      while (page < pages) {
        const result = await this.get<{ page_total: number; users: RawUser[] }>(`/user/${org.id}?page=${page}`)
        pages = result.page_total + 1
        for (const user of result.users) {
          list.push({
            orgId: org.id,
            orgName: org.name,
            id: user.id,
            name: user.name,
            email: user.email ?? null,
            disabled: !!user.disabled,
            connected: !!user.status,
            hasPin: !!user.pin,
            servers: (user.servers ?? []).map((server) => server.name),
          })
        }
        page++
      }
    }
    this.users = { at: Date.now(), list }
    return list
  }

  canCreateProfiles(): boolean {
    return !!this.config.newProfileOrg?.trim()
  }

  async createProfile(email: string): Promise<NewProfile> {
    const address = email.trim().toLowerCase()
    const running = this.creating.get(address)
    if (running) return running
    const job = this.makeProfile(address).finally(() => this.creating.delete(address))
    this.creating.set(address, job)
    return job
  }

  private async makeProfile(address: string): Promise<NewProfile> {
    const wanted = this.config.newProfileOrg?.trim()
    if (!wanted) throw new Error('no VPN group is set for new profiles')
    this.users = null
    const existing = await this.profilesOf(address)
    if (existing.length) {
      const active = existing.find((profile) => !profile.disabled)
      if (!active) throw new Error('the profile of this email is disabled')
      return { profile: active, created: false }
    }
    const orgs = await this.get<{ id: string; name: string }[]>('/organization')
    const org = orgs.find((item) => item.id === wanted || item.name === wanted)
    if (!org) throw new Error(`VPN group ${wanted} not found`)
    const created = await this.call<RawUser | RawUser[]>('POST', `/user/${org.id}`, {
      name: address,
      email: address,
      groups: [],
      pin: null,
      disabled: false,
      network_links: [],
      bypass_secondary: false,
      client_to_client: false,
      mac_addresses: [],
      dns_servers: [],
      dns_suffix: '',
      port_forwarding: [],
    })
    const user = Array.isArray(created) ? created[0] : created
    if (!user?.id) throw new Error('VPN admin did not return the new profile')
    this.users = null
    return {
      created: true,
      profile: {
        orgId: org.id,
        orgName: org.name,
        id: user.id,
        name: user.name ?? address,
        email: user.email ?? address,
        disabled: !!user.disabled,
        connected: false,
        hasPin: false,
        servers: (user.servers ?? []).map((server) => server.name),
      },
    }
  }

  async profilesOf(email: string): Promise<VpnProfile[]> {
    const wanted = email.trim().toLowerCase()
    if (!wanted) return []
    return (await this.profiles()).filter((profile) => profile.email?.toLowerCase() === wanted || profile.name.toLowerCase() === wanted)
  }

  async removePin(profile: VpnProfile): Promise<void> {
    const path = `/user/${profile.orgId}/${profile.id}`
    const user = await this.get<Record<string, unknown>>(path)
    await this.call('PUT', path, { ...user, pin: '' })
    this.users = null
  }

  async servers(): Promise<VpnServer[]> {
    const servers = await this.get<{ name: string; status: string; users_online?: number }[]>('/server')
    return servers.map((server) => ({ name: server.name, online: server.status === 'online', usersOnline: server.users_online ?? 0 }))
  }

  async activity(profile: VpnProfile): Promise<VpnActivity> {
    const servers = await this.get<{ id: string }[]>('/server')
    const output: OutputLine[] = []
    for (const server of servers) {
      const result = await this.get<{ output: string[] }>(`/server/${server.id}/output`).catch(() => ({ output: [] }))
      output.push(...parseServerOutput(result.output))
    }
    output.sort((a, b) => a.at.localeCompare(b.at))
    const log = parseSystemLog((await this.get<{ output: string[] }>('/logs')).output)
    return {
      since: [output[0]?.at, log[0]?.at].filter(Boolean).sort()[0] ?? null,
      attempts: attemptsFor(profile.name, log, output),
      events: connectionEventsFor(profile.id, output),
    }
  }

  async newProfileKit(profile: VpnProfile): Promise<ProfileKit> {
    const user = await this.get<{ otp_secret?: string | null }>(`/user/${profile.orgId}/${profile.id}`)
    const secret = user.otp_secret?.trim()
    if (!secret) throw new Error('the VPN profile has no code secret')
    const data = await this.get<{ key_url?: string }>(`/data/${profile.orgId}/${profile.id}`)
    if (!data.key_url?.startsWith('/')) throw new Error('VPN admin did not return the profile download')
    const download = new URL(data.key_url, `${this.base}/`)
    if (download.origin !== new URL(this.base).origin) throw new Error('VPN admin did not return the profile download')
    const response = await this.http(download, { headers: { Accept: 'application/octet-stream' } })
    if (!response.ok) throw new Error(`VPN profile download failed (${response.status})`)
    const files = ovpnFiles(new Uint8Array(await response.arrayBuffer()))
    if (files.length === 0) throw new Error('the VPN profile download had no .ovpn file')
    return { files, otpUri: otpUri(profile, secret) }
  }
}

export function otpUri(profile: Pick<VpnProfile, 'name' | 'orgName'>, secret: string): string {
  const label = `${encodeURIComponent(profile.name)}@${encodeURIComponent(profile.orgName)}`
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(OTP_ISSUER)}`
}

function paxPath(records: string): string | null {
  for (const line of records.split('\n')) {
    const match = /^\d+ path=(.*)$/.exec(line)
    if (match) return match[1]
  }
  return null
}

export function ovpnFiles(tar: Uint8Array): ProfileFile[] {
  const decoder = new TextDecoder()
  const files: ProfileFile[] = []
  let longName: string | null = null
  let offset = 0
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK)
    if (header.every((byte) => byte === 0)) break
    const field = (start: number, length: number) => decoder.decode(header.subarray(start, start + length)).split('\0')[0]
    const size = Number.parseInt(field(124, 12).trim() || '0', 8)
    if (!Number.isSafeInteger(size) || size < 0 || offset + TAR_BLOCK + size > tar.length) break
    const body = tar.subarray(offset + TAR_BLOCK, offset + TAR_BLOCK + size)
    offset += TAR_BLOCK + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    const type = field(156, 1)
    if (type === 'x') {
      longName = paxPath(decoder.decode(body))
      continue
    }
    if (type === 'L') {
      longName = decoder.decode(body).split('\0')[0]
      continue
    }
    const prefix = field(257, 6) === 'ustar' ? field(345, 155) : ''
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100))
    longName = null
    const filename = name.split('/').pop() ?? ''
    if ((type === '0' || type === '') && filename.toLowerCase().endsWith('.ovpn')) files.push({ filename, data: body.slice() })
  }
  return files
}
