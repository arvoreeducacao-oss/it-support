import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import { IdentityRefused, PolenIdentity, polenIdentityFromEnv } from './polen-identity.ts'

const NOW_MS = 1_800_000_000_000
const NOW = NOW_MS / 1000

function keys(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'ES256' } }
}

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

function token(key: ReturnType<typeof keys>, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
  const input = `${part({ alg: 'ES256', typ: 'at+jwt', kid: key.kid, ...header })}.${part(claims)}`
  const signature = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' })
  return `Bearer ${input}.${signature.toString('base64url')}`
}

const config = { jwksUrl: 'http://org.internal/org/.well-known/jwks.json', issuer: 'https://polen.example/org', audience: 'it-support', subjects: new Set(['agent:ti']) }

const good = { iss: config.issuer, aud: 'it-support', sub: 'agent:ti', email: 'ti@agents.example', iat: NOW, nbf: NOW, exp: NOW + 300 }

function identity(published: ReturnType<typeof keys>[]) {
  let fetches = 0
  const verifier = new PolenIdentity(
    config,
    async () => {
      fetches += 1
      return { keys: published.map((key) => key.jwk) }
    },
    () => NOW_MS,
  )
  return { verifier, fetches: () => fetches }
}

test('a token signed by Polen for the IT agent is accepted', async () => {
  const key = keys('k1')
  const { verifier } = identity([key])
  assert.deepEqual(await verifier.verify(token(key, good)), { subject: 'agent:ti', email: 'ti@agents.example' })
})

test('the keys are fetched once and reused', async () => {
  const key = keys('k1')
  const { verifier, fetches } = identity([key])
  await verifier.verify(token(key, good))
  await verifier.verify(token(key, good))
  assert.equal(fetches(), 1)
})

test('a token from another agent, audience, issuer or time is refused', async () => {
  const key = keys('k1')
  const { verifier } = identity([key])
  for (const claims of [
    { ...good, sub: 'agent:other' },
    { ...good, sub: 'person-1' },
    { ...good, aud: 'propolis' },
    { ...good, iss: 'https://evil.example/org' },
    { ...good, exp: NOW - 60 },
    { ...good, nbf: NOW + 600 },
  ]) {
    await assert.rejects(verifier.verify(token(key, claims)), IdentityRefused)
  }
})

test('a token signed by a key Polen does not publish is refused', async () => {
  const published = keys('k1')
  const stranger = keys('k1')
  const { verifier } = identity([published])
  await assert.rejects(verifier.verify(token(stranger, good)), /bad signature/)
})

test('an unknown key id, a missing token or another algorithm is refused', async () => {
  const key = keys('k1')
  const { verifier } = identity([key])
  await assert.rejects(verifier.verify(token(keys('k2'), good)), /unknown signing key/)
  await assert.rejects(verifier.verify(undefined), /missing bearer/)
  await assert.rejects(verifier.verify(token(key, good, { alg: 'none' })), /unexpected token header/)
})

test('the settings come from the environment, and are off without an agent', () => {
  assert.equal(polenIdentityFromEnv({ POLEN_JWKS_URL: 'http://a', POLEN_ISSUER: 'i', POLEN_AUDIENCE: 'a' }), null)
  const parsed = polenIdentityFromEnv({ POLEN_JWKS_URL: 'http://a', POLEN_ISSUER: 'i', POLEN_AUDIENCE: 'a', POLEN_AGENT_SUBJECTS: 'agent:ti, agent:two' })
  assert.deepEqual([...(parsed?.subjects ?? [])], ['agent:ti', 'agent:two'])
})

test('a key Polen stopped publishing is refused once the cached keys are old', async () => {
  const old = keys('k1')
  const next = keys('k2')
  let published = [old]
  let now = NOW_MS
  const verifier = new PolenIdentity(config, async () => ({ keys: published.map((key) => key.jwk) }), () => now)
  const fresh = (key: ReturnType<typeof keys>) => token(key, { ...good, iat: now / 1000, nbf: now / 1000, exp: now / 1000 + 300 })
  await verifier.verify(fresh(old))
  published = [next]
  now += 5 * 60_000
  await assert.rejects(verifier.verify(fresh(old)), /unknown signing key/)
  assert.equal((await verifier.verify(fresh(next))).subject, 'agent:ti')
})

test('when the keys cannot be refreshed, a cached key is not trusted', async () => {
  const key = keys('k1')
  let failing = false
  let now = NOW_MS
  const verifier = new PolenIdentity(
    config,
    async () => {
      if (failing) throw new Error('jwks answered 503')
      return { keys: [key.jwk] }
    },
    () => now,
  )
  await verifier.verify(token(key, good))
  failing = true
  now += 5 * 60_000
  await assert.rejects(verifier.verify(token(key, { ...good, exp: now / 1000 + 300 })), /503/)
})
