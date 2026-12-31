import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { RELAY_SIGNATURE_HEADER, RELAY_TIMESTAMP_HEADER, SlackRelay, relayConfig } from './relay.ts'

const NOW_MS = 1_800_000_000_000

type Sent = { url: string; init: RequestInit }

function relayWith(secret: string | null, status = 202, fail = false) {
  const sent: Sent[] = []
  const relay = new SlackRelay(
    { url: 'http://jobs.internal:3340/slack/relay', channels: new Set(['C0JOBS']), actions: ['revoke_access'], secret },
    async (url, init) => {
      sent.push({ url, init })
      if (fail) throw new Error('connection refused')
      return new Response(null, { status })
    },
    () => NOW_MS,
  )
  return { relay, sent }
}

test('without SLACK_RELAY_URL nothing is relayed', () => {
  assert.equal(relayConfig({}), null)
})

test('the relay reads its channels, actions and secret from configuration', () => {
  const config = relayConfig({
    SLACK_RELAY_URL: 'http://jobs.internal:3340/slack/relay',
    SLACK_RELAY_CHANNELS: 'C0JOBS, C0OTHER',
    SLACK_RELAY_ACTIONS: 'revoke_access,revoke_access_with_likely',
    SLACK_RELAY_SECRET: 's3cret',
  })
  assert.deepEqual(config && { ...config, channels: [...config.channels] }, {
    url: 'http://jobs.internal:3340/slack/relay',
    channels: ['C0JOBS', 'C0OTHER'],
    actions: ['revoke_access', 'revoke_access_with_likely'],
    secret: 's3cret',
  })
})

test('a relay address without channels or with another scheme is refused at start', () => {
  assert.throws(() => relayConfig({ SLACK_RELAY_URL: 'http://jobs.internal/slack/relay' }))
  assert.throws(() => relayConfig({ SLACK_RELAY_URL: 'file:///etc/passwd', SLACK_RELAY_CHANNELS: 'C0JOBS' }))
})

test('the relay owns only its channels', () => {
  const { relay } = relayWith('s3cret')
  assert.equal(relay.owns('C0JOBS'), true)
  assert.equal(relay.owns('C0GENERAL'), false)
  assert.equal(relay.owns('D0DIRECT'), false)
  assert.equal(relay.owns(undefined), false)
})

test('the payload goes signed over the body and time, without the verification token', async () => {
  const { relay, sent } = relayWith('s3cret')
  assert.equal(await relay.forward({ token: 'legacy', type: 'block_actions', channel: { id: 'C0JOBS' } }), true)
  assert.equal(sent.length, 1)
  const body = String(sent[0].init.body)
  assert.deepEqual(JSON.parse(body), { type: 'block_actions', channel: { id: 'C0JOBS' } })
  const headers = sent[0].init.headers as Record<string, string>
  const timestamp = String(NOW_MS / 1000)
  assert.equal(headers[RELAY_TIMESTAMP_HEADER], timestamp)
  assert.equal(headers[RELAY_SIGNATURE_HEADER], `v1=${createHmac('sha256', 's3cret').update(`v1:${timestamp}:${body}`).digest('hex')}`)
  assert.equal(sent[0].init.redirect, 'error')
})

test('without a secret nothing leaves unsigned', async () => {
  const { relay, sent } = relayWith(null)
  assert.equal(await relay.forward({ type: 'block_actions' }), false)
  assert.equal(sent.length, 0)
})

test('a refused or unreachable service is reported as not relayed', async () => {
  assert.equal(await relayWith('s3cret', 401).relay.forward({ type: 'block_actions' }), false)
  assert.equal(await relayWith('s3cret', 202, true).relay.forward({ type: 'block_actions' }), false)
})
