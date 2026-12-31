import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_WARNED_THREADS, TicketsRelay, isPersonDirectMessage, ticketsRelayConfig } from './tickets-relay.ts'

const dm = { type: 'message', channel_type: 'im', channel: 'D0ANA', user: 'U0ANA', ts: '1.1' }

function relay(ok: boolean) {
  const forwarded: object[] = []
  const warned: string[] = []
  const tickets = new TicketsRelay({
    relay: {
      forward: async (body: object) => {
        forwarded.push(body)
        return ok
      },
    },
    warn: async (channel, threadTs) => void warned.push(`${channel}:${threadTs}`),
  })
  return { tickets, forwarded, warned }
}

test('without TICKETS_RELAY_URL there is no relay', () => {
  assert.equal(ticketsRelayConfig({}), null)
  assert.throws(() => ticketsRelayConfig({ TICKETS_RELAY_URL: 'http://propolis/slack/relay/ti' }), /TICKETS_RELAY_SECRET/)
  assert.throws(() => ticketsRelayConfig({ TICKETS_RELAY_URL: 'file:///etc/passwd', TICKETS_RELAY_SECRET: 's' }), /http/)
  assert.deepEqual(ticketsRelayConfig({ TICKETS_RELAY_URL: 'http://propolis/slack/relay/ti', TICKETS_RELAY_SECRET: ' s ' }), { url: 'http://propolis/slack/relay/ti', secret: 's' })
})

test('messages, thread replies and file shares from people in a direct message are relayed', () => {
  assert.equal(isPersonDirectMessage(dm), true)
  assert.equal(isPersonDirectMessage({ ...dm, thread_ts: '1.0' }), true)
  assert.equal(isPersonDirectMessage({ ...dm, subtype: 'file_share' }), true)
})

test('bot messages, edits, channels and other events are not relayed', () => {
  assert.equal(isPersonDirectMessage({ ...dm, bot_id: 'B1' }), false)
  assert.equal(isPersonDirectMessage({ ...dm, subtype: 'message_changed' }), false)
  assert.equal(isPersonDirectMessage({ ...dm, channel_type: 'channel' }), false)
  assert.equal(isPersonDirectMessage({ type: 'app_mention', channel: 'C1', user: 'U1', ts: '1' }), false)
  assert.equal(isPersonDirectMessage(undefined), false)
})

test('a relayed message stops in the relay', async () => {
  const { tickets, forwarded, warned } = relay(true)
  const body = { event: dm }
  assert.equal(await tickets.handle(body, dm), true)
  assert.deepEqual(forwarded, [body])
  assert.deepEqual(warned, [])
})

test('a failed relay warns the person once per thread and still stops it in the relay', async () => {
  const { tickets, warned } = relay(false)
  await tickets.handle({}, { ...dm, ts: '2.1', thread_ts: '2.0' })
  await tickets.handle({}, { ...dm, ts: '2.2', thread_ts: '2.0' })
  await tickets.handle({}, dm)
  assert.deepEqual(warned, ['D0ANA:2.0', 'D0ANA:1.1'])
})

test('other events pass through', async () => {
  const { tickets, forwarded } = relay(true)
  assert.equal(await tickets.handle({}, { ...dm, channel_type: 'channel' }), false)
  assert.deepEqual(forwarded, [])
})

test('the threads already warned are capped during a long outage', async () => {
  const { tickets, warned } = relay(false)
  for (let index = 0; index <= MAX_WARNED_THREADS + 5; index += 1) await tickets.handle({}, { ...dm, ts: `${index}.1` })
  assert.equal(tickets.warnedThreads, MAX_WARNED_THREADS)
  await tickets.handle({}, { ...dm, ts: '0.1' })
  assert.equal(warned.at(-1), 'D0ANA:0.1')
})
