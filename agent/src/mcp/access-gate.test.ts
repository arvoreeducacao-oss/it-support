import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GuardRequestView, Guards } from '../api/guard.ts'
import type { Audit, AuditEntry } from '../audit.ts'
import { waitingAccessGate } from './access-gate.ts'

const NOW_MS = 1_800_000_000_000
const NOW = NOW_MS / 1000
const pc = { id: 'node//pc', name: 'ANA-PC', kind: 'pc' as const }

function view(status: GuardRequestView['status'], decidedAt: number | null = null): GuardRequestView {
  return { id: 'r1', node: pc.id, kind: 'ai', status, reason: 'VPN', createdAt: NOW - 30, expiresAt: NOW + 270, decidedAt, decidedUser: null, until: null, grantExpiresAt: null }
}

function gate(options: { open?: boolean; latest?: GuardRequestView | null; owner?: string | null; email?: string | null }) {
  const requested: string[] = []
  const notified: string[] = []
  const audited: AuditEntry[] = []
  const guards = {
    has: () => true,
    openFor: () => options.open ?? false,
    latestFor: async () => options.latest ?? null,
    request: async (input: { holder: string }) => {
      requested.push(input.holder)
      return view('pending')
    },
  } as unknown as Guards
  const access = waitingAccessGate({
    guards,
    online: async () => true,
    audit: { record: async (entry: AuditEntry) => void audited.push(entry) } as unknown as Audit,
    holder: 'request:TI-12',
    email: options.email === undefined ? 'ana@example.com' : options.email,
    ownerEmail: async () => (options.owner === undefined ? 'Ana@example.com' : options.owner),
    text: 'VPN',
    reason: 'VPN',
    notify: async (name) => void notified.push(name),
    now: () => NOW_MS,
  })
  return { access, requested, notified, audited }
}

test('an open guard for this request lets the tool act', async () => {
  assert.equal(await gate({ open: true }).access.open(pc), true)
})

test('a closed guard asks the person on their screen once and tells the agent to call again', async () => {
  const { access, requested, notified } = gate({})
  assert.match(String(await access.open(pc)), /Call this tool again after they click Allow/)
  assert.deepEqual(requested, ['request:TI-12'])
  assert.deepEqual(notified, ['ANA-PC'])
})

test('a pending request is not asked twice', async () => {
  const { access, requested, notified } = gate({ latest: view('pending') })
  assert.match(String(await access.open(pc)), /Still waiting/)
  assert.deepEqual(requested, [])
  assert.deepEqual(notified, [])
})

test('a recent refusal is not asked again right away', async () => {
  const { access, requested } = gate({ latest: view('refused', NOW - 60) })
  assert.match(String(await access.open(pc)), /Do not ask again right now/)
  assert.deepEqual(requested, [])
})

test('only the owner of the computer can be asked', async () => {
  const other = gate({ owner: 'bruno@example.com' })
  assert.match(String(await other.access.open(pc)), /not the owner/)
  assert.deepEqual(other.requested, [])
  assert.equal(other.audited[0]?.action, 'guard request refused')
  const noEmail = gate({ email: null })
  assert.match(String(await noEmail.access.open(pc)), /not the owner/)
})

test('an approval whose window ended asks the person again', async () => {
  const ended = { ...view('approved', NOW - 3_600), until: NOW - 60 }
  const { access, requested, notified } = gate({ latest: ended })
  assert.match(String(await access.open(pc)), /Call this tool again after they click Allow/)
  assert.deepEqual(requested, ['request:TI-12'])
  assert.deepEqual(notified, ['ANA-PC'])
})

test('an approval still in its window waits for the computer to come online', async () => {
  const { access, requested } = gate({ latest: { ...view('approved', NOW - 30), until: NOW + 1_000 } })
  assert.match(String(await access.open(pc)), /not online yet/)
  assert.deepEqual(requested, [])
})
