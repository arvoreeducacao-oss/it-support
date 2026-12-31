import { createPublicKey, verify } from 'node:crypto'

export type PolenCaller = { subject: string; email: string | null }

export type PolenIdentityConfig = {
  jwksUrl: string
  issuer: string
  audience: string
  subjects: ReadonlySet<string>
  leewaySeconds?: number
}

type Jwk = { kid?: string; kty?: string; crv?: string; x?: string; y?: string; alg?: string; use?: string }

type FetchJwks = (url: string) => Promise<{ keys?: Jwk[] }>

export class IdentityRefused extends Error {}

const JWKS_REFRESH_MS = 60_000
const JWKS_MAX_AGE_MS = 5 * 60_000

function decodePart(part: string): Record<string, unknown> {
  const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityRefused('malformed token')
  return value as Record<string, unknown>
}

const defaultFetch: FetchJwks = async (url) => {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
  if (!response.ok) throw new Error(`jwks answered ${response.status}`)
  return (await response.json()) as { keys?: Jwk[] }
}

export function polenIdentityFromEnv(env: NodeJS.ProcessEnv = process.env): PolenIdentityConfig | null {
  const jwksUrl = env.POLEN_JWKS_URL?.trim()
  const issuer = env.POLEN_ISSUER?.trim()
  const audience = env.POLEN_AUDIENCE?.trim()
  const subjects = (env.POLEN_AGENT_SUBJECTS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (!jwksUrl || !issuer || !audience || subjects.length === 0) return null
  return { jwksUrl, issuer, audience, subjects: new Set(subjects) }
}

export class PolenIdentity {
  private keys = new Map<string, Jwk>()
  private fetchedAt = 0

  constructor(
    private readonly config: PolenIdentityConfig,
    private readonly fetchJwks: FetchJwks = defaultFetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async refresh(): Promise<void> {
    const body = await this.fetchJwks(this.config.jwksUrl)
    const keys = new Map<string, Jwk>()
    for (const key of body.keys ?? []) if (key.kid && key.kty === 'EC' && key.crv === 'P-256') keys.set(key.kid, key)
    this.keys = keys
    this.fetchedAt = this.now()
  }

  private async keyFor(kid: string): Promise<Jwk> {
    const age = this.now() - this.fetchedAt
    if (this.fetchedAt === 0 || age >= JWKS_MAX_AGE_MS) await this.refresh()
    const known = this.keys.get(kid)
    if (known) return known
    if (this.now() - this.fetchedAt >= JWKS_REFRESH_MS) await this.refresh()
    const fresh = this.keys.get(kid)
    if (!fresh) throw new IdentityRefused('unknown signing key')
    return fresh
  }

  async verify(authorization: string | undefined): Promise<PolenCaller> {
    const match = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(authorization?.trim() ?? '')
    if (!match) throw new IdentityRefused('missing bearer token')
    const [, head, body, signature] = match
    const header = decodePart(head)
    if (header.alg !== 'ES256' || typeof header.kid !== 'string') throw new IdentityRefused('unexpected token header')
    const jwk = await this.keyFor(header.kid)
    const valid = verify(
      'sha256',
      Buffer.from(`${head}.${body}`, 'utf8'),
      { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    )
    if (!valid) throw new IdentityRefused('bad signature')
    const claims = decodePart(body)
    const seconds = Math.floor(this.now() / 1000)
    const leeway = this.config.leewaySeconds ?? 30
    if (claims.iss !== this.config.issuer) throw new IdentityRefused('wrong issuer')
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!audiences.includes(this.config.audience)) throw new IdentityRefused('wrong audience')
    if (typeof claims.exp !== 'number' || claims.exp + leeway <= seconds) throw new IdentityRefused('expired token')
    if (typeof claims.nbf === 'number' && claims.nbf - leeway > seconds) throw new IdentityRefused('token not valid yet')
    if (typeof claims.sub !== 'string' || !this.config.subjects.has(claims.sub)) throw new IdentityRefused('this caller may not use the IT tools')
    return { subject: claims.sub, email: typeof claims.email === 'string' ? claims.email : null }
  }
}
