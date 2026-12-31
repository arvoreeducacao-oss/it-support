import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type PropolisRequest, parseRequest } from './propolis.ts'
import { ScopeRefused, scopeFor } from './scope.ts'

const open: PropolisRequest = {
  id: 'TI-12',
  board: 'ti',
  stage: 'investigating',
  title: 'VPN refuses the code',
  requesterSlackId: 'U0ANA',
  slack: { channel: 'D0ANA', threadTs: '1700000000.000100', source: 'dm' },
}

function deps(request: PropolisRequest | null, imChannel: string | null = 'D0ANA') {
  const asked: string[] = []
  return {
    asked,
    deps: {
      board: 'ti',
      read: async (id: string) => {
        asked.push(id)
        return request
      },
      directMessageWith: async (user: string) => {
        asked.push(`im:${user}`)
        return imChannel
      },
    },
  }
}

test('an open IT request from a direct message acts for its requester', async () => {
  const { deps: d, asked } = deps(open)
  assert.deepEqual(await scopeFor(d, ' TI-12 '), { request: open, slackId: 'U0ANA', channel: 'D0ANA', threadTs: '1700000000.000100' })
  assert.deepEqual(asked, ['TI-12', 'im:U0ANA'])
})

test('a malformed id is refused before reading the board', async () => {
  const { deps: d, asked } = deps(open)
  await assert.rejects(scopeFor(d, 'ana@example.com'), ScopeRefused)
  await assert.rejects(scopeFor(d, '../TI-1'), ScopeRefused)
  assert.deepEqual(asked, [])
})

test('requests from another board, closed, outside a direct message or missing are refused', async () => {
  for (const request of [
    null,
    { ...open, board: 'tech' },
    { ...open, stage: 'done' },
    { ...open, slack: { ...open.slack!, source: 'channel' } },
    { ...open, slack: null },
    { ...open, requesterSlackId: null },
  ]) {
    await assert.rejects(scopeFor(deps(request).deps, 'TI-12'), ScopeRefused)
  }
})

test('the conversation must be a direct message with the requester themself', async () => {
  await assert.rejects(scopeFor(deps(open, 'D0BRUNO').deps, 'TI-12'), /not a direct message with its requester/)
  await assert.rejects(scopeFor(deps(open, null).deps, 'TI-12'), ScopeRefused)
})

test('the request read from Propolis keeps only what the tools need', () => {
  const parsed = parseRequest(
    JSON.stringify({
      id: 'TI-3',
      board: 'ti',
      stage: 'new',
      title: 'Laptop',
      requester: 'slack:U0ANA',
      requester_slack_id: 'U0ANA',
      slack: { channel: 'D0ANA', thread_ts: '1.2', source: 'dm' },
      activities: [{ kind: 'message' }],
    }),
  )
  assert.deepEqual(parsed, { id: 'TI-3', board: 'ti', stage: 'new', title: 'Laptop', requesterSlackId: 'U0ANA', slack: { channel: 'D0ANA', threadTs: '1.2', source: 'dm' } })
  assert.equal(parseRequest('not json'), null)
  assert.equal(parseRequest('{"id":"TI-3"}'), null)
})
