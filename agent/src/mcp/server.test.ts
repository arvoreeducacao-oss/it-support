import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { type ToolSet, tool } from 'ai'
import { z } from 'zod'
import type { Audit, AuditEntry } from '../audit.ts'
import { PendingApprovals, Waiting } from './it-tools.ts'
import { IdentityRefused } from './polen-identity.ts'
import { type RequestScope, ScopeRefused } from './scope.ts'
import { type McpDeps, runTool, startMcpServer } from './server.ts'

const caller = { subject: 'agent:ti', email: 'ti@agents.example' }

const scope: RequestScope = {
  request: { id: 'TI-12', board: 'ti', stage: 'new', title: 'VPN', requesterSlackId: 'U0ANA', slack: { channel: 'D0ANA', threadTs: '1.2', source: 'dm' } },
  slackId: 'U0ANA',
  channel: 'D0ANA',
  threadTs: '1.2',
}

function fakeTools(calls: string[]): ToolSet {
  return {
    check_vpn: tool({ description: 'Read the VPN.', inputSchema: z.object({}), execute: async () => 'profile connected' }),
    send_vpn_link: tool({
      description: 'Post the profile.',
      inputSchema: z.object({ reason: z.enum(['expired_or_lost', 'code_refused']) }),
      execute: async ({ reason }) => {
        calls.push(`send:${reason}`)
        return 'Posted the profile files and their steps here.'
      },
    }),
    list_pcs: tool({ description: 'PCs', inputSchema: z.object({}), execute: async () => '- ANA-PC — on' }),
    list_phones: tool({ description: 'Phones', inputSchema: z.object({}), execute: async () => '- Ana phone — connected' }),
    run_command: tool({
      description: 'Run.',
      inputSchema: z.object({ pc: z.string(), command: z.string(), reason: z.string() }),
      execute: async (): Promise<string> => {
        throw new Waiting('Still waiting for an IT operator.')
      },
    }),
  }
}

function deps(overrides: Partial<McpDeps> = {}) {
  const audited: AuditEntry[] = []
  const calls: string[] = []
  const scoped: string[] = []
  const value: McpDeps = {
    serviceKey: 'service-key',
    verify: async (authorization) => {
      if (authorization !== 'Bearer good') throw new IdentityRefused('bad signature')
      return caller
    },
    scope: async (id) => {
      scoped.push(id)
      if (id !== 'TI-12') throw new ScopeRefused(`Request ${id} is not on the IT board.`)
      return scope
    },
    tools: async () => fakeTools(calls),
    catalog: () => fakeTools([]),
    audit: { record: async (entry: AuditEntry) => void audited.push(entry) } as unknown as Audit,
    ...overrides,
  }
  return { value, audited, calls, scoped }
}

test('a tool runs for the request, without the request id in its own input, and is audited with the agent', async () => {
  const { value, audited, calls } = deps()
  const result = await runTool(value, caller, 'send_vpn_profile', { request: 'TI-12', reason: 'code_refused' })
  assert.deepEqual(result, { content: [{ type: 'text', text: 'Posted the profile files and their steps here.' }] })
  assert.deepEqual(calls, ['send:code_refused'])
  assert.deepEqual(audited, [{ operator: 'agent:ti', pc: 'MCP', action: 'mcp: send_vpn_profile', detail: 'TI-12' }])
})

test('a request outside the IT board is refused before any tool runs', async () => {
  const { value, calls } = deps()
  const result = await runTool(value, caller, 'send_vpn_profile', { request: 'PED-3', reason: 'code_refused' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /not on the IT board/)
  assert.deepEqual(calls, [])
})

test('waiting for an approval is an answer, not an error', async () => {
  const { value } = deps()
  const result = await runTool(value, caller, 'run_command', { request: 'TI-12', pc: 'ANA-PC', command: 'ipconfig', reason: 'read the network' })
  assert.deepEqual(result, { content: [{ type: 'text', text: 'Still waiting for an IT operator.' }] })
})

test('list_devices joins computers and phones', async () => {
  const { value } = deps()
  const result = await runTool(value, caller, 'list_devices', { request: 'TI-12' })
  assert.equal(result.content[0].text, '- ANA-PC — on\n- Ana phone — connected')
})

test('the approval of a command waits once, then returns the decision on the next call', async () => {
  const pending = new PendingApprovals()
  let decide: (approved: boolean) => void = () => undefined
  const ask = () => new Promise<{ approved: boolean; by: string }>((resolve) => (decide = (approved) => resolve({ approved, by: 'it@example' })))
  await assert.rejects(pending.decide('TI-12|pc|ipconfig', ask), Waiting)
  await assert.rejects(pending.decide('TI-12|pc|ipconfig', ask), /Still waiting/)
  decide(true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(await pending.decide('TI-12|pc|ipconfig', ask), { approved: true, by: 'it@example' })
  await assert.rejects(pending.decide('TI-12|pc|ipconfig', ask), Waiting)
})

test('over HTTP, only a caller with the service key and a Polen signature lists and calls the tools, each with a request field', async () => {
  const { value } = deps()
  const server = startMcpServer(value, 0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)
  try {
    const refused = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-connector-key': 'service-key' }, body: '{}' })
    assert.equal(refused.status, 401)
    const keyless = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer good' }, body: '{}' })
    assert.equal(keyless.status, 401)
    const wrongKey = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer good', 'x-connector-key': 'other' }, body: '{}' })
    assert.equal(wrongKey.status, 401)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: 'Bearer good', 'x-connector-key': 'service-key' } } }),
    )
    const { tools } = await client.listTools()
    const names = tools.map((item) => item.name).sort()
    assert.deepEqual(names, ['check_vpn', 'list_devices', 'run_command', 'send_vpn_profile'])
    for (const item of tools) assert.ok((item.inputSchema.required ?? []).includes('request'), item.name)
    const result = (await client.callTool({ name: 'check_vpn', arguments: { request: 'TI-12' } })) as { content: { text: string }[] }
    assert.equal(result.content[0].text, 'profile connected')
    await client.close()
  } finally {
    server.close()
  }
})

test('decided and abandoned approvals are dropped after a while', async () => {
  let now = 0
  const pending = new PendingApprovals(() => now)
  const never = () => new Promise<{ approved: boolean }>(() => undefined)
  const approved = () => Promise.resolve({ approved: true, by: 'it@example' })
  await assert.rejects(pending.decide('a', approved), Waiting)
  await assert.rejects(pending.decide('b', never), Waiting)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pending.size, 2)
  now += 60 * 60_000
  await assert.rejects(pending.decide('c', never), Waiting)
  assert.equal(pending.size, 2)
  now += 24 * 60 * 60_000
  await assert.rejects(pending.decide('d', never), Waiting)
  assert.equal(pending.size, 1)
})

test('a late failure of an old approval request does not drop the newer one', async () => {
  let now = 0
  const pending = new PendingApprovals(() => now)
  let failOld: (error: Error) => void = () => undefined
  const old = () => new Promise<{ approved: boolean }>((_resolve, reject) => { failOld = reject })
  const never = () => new Promise<{ approved: boolean }>(() => undefined)
  await assert.rejects(pending.decide('k', old), Waiting)
  now = 25 * 60 * 60_000
  await assert.rejects(pending.decide('k', never), Waiting)
  failOld(new Error('late'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pending.size, 1)
  await assert.rejects(pending.decide('k', never), /Still waiting/)
})
