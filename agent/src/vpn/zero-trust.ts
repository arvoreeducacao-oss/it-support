export type ZeroTrustConfig = {
  accountId: string
  token: string
  team: string
  seatLimit: number | null
  fetch?: typeof fetch
}

export type ZeroTrustDevice = { id: string; name: string; type: string; clientVersion: string | null; lastSeenAt: string | null }

export type LiveStatus = { status: string; mode: string | null }

export type Seats = { used: number; limit: number | null; hasSeat: boolean }

export type AccessSignIn = { app: string; allowed: boolean; at: string; ip: string }

export type SignIns = { signIns: AccessSignIn[]; complete: boolean }

export type VpnTool = { name: string; address: string; cloudflareOne: boolean; pritunl: 'sign-in' | 'no sign-in' | null; somePeopleOnly: boolean }

type Rule = { device_posture?: unknown; ip?: { ip?: string }; email_domain?: unknown; everyone?: unknown }

type RawPolicy = { decision?: string; include?: Rule[]; require?: Rule[] }

type RawApp = { name?: string; domain?: string; type?: string; policies?: RawPolicy[] }

type Envelope<T> = { success: boolean; result: T; result_info?: { cursor?: string; total_pages?: number; page?: number } }

type RawDevice = { id?: string; name?: string; device_type?: string; client_version?: string; last_seen_at?: string; last_seen_user?: { email?: string } }

type RawAccessUser = { email?: string; access_seat?: boolean; gateway_seat?: boolean }

type RawSignIn = { user_email?: string; app_domain?: string; allowed?: boolean; created_at?: string; ip_address?: string }

export function signInSearchTerm(email: string): string {
  const local = email.trim().toLowerCase().split('@')[0] ?? ''
  const longest = (local.match(/[a-z0-9]+/g) ?? []).reduce((best, part) => (part.length > best.length ? part : best), '')
  return longest.length >= SHORTEST_SEARCH ? longest : ''
}

function vpnToolOf(app: RawApp, exitIps: string[]): VpnTool | null {
  if (!app.domain || app.type !== 'self_hosted') return null
  const opening = (app.policies ?? []).filter((policy) => policy.decision === 'allow' || policy.decision === 'bypass')
  const rulesOf = (policy: RawPolicy) => [...(policy.include ?? []), ...(policy.require ?? [])]
  const throughPritunl = (rule: Rule) => {
    const ip = rule.ip?.ip?.replace(/\/(32|128)$/, '')
    return !!ip && (exitIps.length === 0 || exitIps.includes(ip))
  }
  const cloudflare = opening.filter((policy) => rulesOf(policy).some((rule) => rule.device_posture))
  const pritunl = opening.filter((policy) => rulesOf(policy).some(throughPritunl))
  if (cloudflare.length === 0 && pritunl.length === 0) return null
  const onlyTheVpn = (rule: Rule) => Object.keys(rule).every((kind) => kind === 'device_posture' || kind === 'ip')
  const forEveryone = (policy: RawPolicy) =>
    (policy.include ?? []).some((rule) => rule.email_domain || rule.everyone || rule.ip) && (policy.require ?? []).every(onlyTheVpn)
  return {
    name: app.name ?? app.domain,
    address: app.domain,
    cloudflareOne: cloudflare.length > 0,
    pritunl: pritunl.length === 0 ? null : pritunl.some((policy) => policy.decision === 'bypass') ? 'no sign-in' : 'sign-in',
    somePeopleOnly: ![...cloudflare, ...pritunl].some(forEveryone),
  }
}

const API = 'https://api.cloudflare.com/client/v4'
const APPS_PAGE = 100
const SIGN_IN_PAGE = 200
const SIGN_IN_PAGES = 10
const SHORTEST_SEARCH = 3

export class ZeroTrust {
  private readonly http: typeof fetch

  constructor(private readonly config: ZeroTrustConfig) {
    this.http = config.fetch ?? fetch
  }

  get team(): string {
    return this.config.team
  }

  private async get<T>(path: string, query: Record<string, string | number> = {}): Promise<Envelope<T>> {
    const url = new URL(`${API}/accounts/${this.config.accountId}${path}`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
    const response = await this.http(url, { headers: { Authorization: `Bearer ${this.config.token}`, Accept: 'application/json' } })
    if (!response.ok) throw new Error(`Cloudflare ${path.split('/')[1]} failed (${response.status})`)
    return (await response.json()) as Envelope<T>
  }

  async devicesOf(email: string): Promise<ZeroTrustDevice[]> {
    const wanted = email.trim().toLowerCase()
    if (!wanted) return []
    const result = await this.get<RawDevice[]>('/devices/physical-devices', { 'last_seen_user.email': wanted, per_page: 20 })
    return (result.result ?? [])
      .filter((device) => device.last_seen_user?.email?.toLowerCase() === wanted)
      .map((device) => ({
        id: device.id ?? '',
        name: device.name ?? '?',
        type: device.device_type ?? '?',
        clientVersion: device.client_version ?? null,
        lastSeenAt: device.last_seen_at ?? null,
      }))
  }

  async liveStatus(deviceId: string): Promise<LiveStatus | null> {
    if (!deviceId) return null
    const result = await this.get<{ status?: string; mode?: string }>(`/dex/devices/${deviceId}/fleet-status/live`, { since_minutes: 10 })
    return result.result?.status ? { status: result.result.status, mode: result.result.mode ?? null } : null
  }

  async signInsOf(email: string, since: Date): Promise<SignIns> {
    const wanted = email.trim().toLowerCase()
    if (!wanted) return { signIns: [], complete: true }
    const term = signInSearchTerm(wanted)
    const query: Record<string, string | number> = { since: since.toISOString(), direction: 'desc', per_page: SIGN_IN_PAGE }
    if (term) Object.assign(query, { email: term, emailOp: 'contains' })
    const signIns: AccessSignIn[] = []
    for (let page = 1; page <= SIGN_IN_PAGES; page++) {
      const rows = (await this.get<RawSignIn[]>('/access/logs/access_requests', { ...query, page })).result ?? []
      for (const row of rows) {
        if (row.user_email?.toLowerCase() !== wanted || !row.app_domain || !row.created_at) continue
        signIns.push({ app: row.app_domain, allowed: !!row.allowed, at: row.created_at, ip: row.ip_address ?? '' })
      }
      if (rows.length < SIGN_IN_PAGE) return { signIns, complete: true }
    }
    return { signIns, complete: false }
  }

  async vpnTools(exitIps: string[]): Promise<VpnTool[]> {
    const tools: VpnTool[] = []
    for (let page = 1; page <= 10; page++) {
      const rows = (await this.get<RawApp[]>('/access/apps', { page, per_page: APPS_PAGE })).result ?? []
      for (const row of rows) {
        const tool = vpnToolOf(row, exitIps)
        if (tool) tools.push(tool)
      }
      if (rows.length < APPS_PAGE) break
    }
    return tools.sort((a, b) => a.name.localeCompare(b.name))
  }

  async seats(email: string): Promise<Seats> {
    const wanted = email.trim().toLowerCase()
    const users: RawAccessUser[] = []
    for (let page = 1; page <= 20; page++) {
      const result = await this.get<RawAccessUser[]>('/access/users', { page, per_page: 100 })
      users.push(...(result.result ?? []))
      const pages = result.result_info?.total_pages ?? 1
      if (page >= pages || (result.result ?? []).length === 0) break
    }
    const seated = users.filter((user) => user.access_seat || user.gateway_seat)
    return {
      used: seated.length,
      limit: this.config.seatLimit,
      hasSeat: seated.some((user) => user.email?.toLowerCase() === wanted),
    }
  }
}
