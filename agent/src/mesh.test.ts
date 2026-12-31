import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { Mesh } from './mesh.ts'

type ConsoleReply = { action: 'msg'; type: 'console'; nodeid: string; value: string }
type CommandWaiter = { resolve: (output: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; buffer: string; endMark: string }
type MeshInternals = {
  commandWaiters: Map<string, CommandWaiter>
  deliverConsole: (reply: ConsoleReply) => void
  connect: () => Promise<{ send: (data: string) => void }>
  request: (command: Record<string, unknown>) => Promise<Record<string, unknown>>
  deliver: (reply: Record<string, unknown> & { action: string }) => void
}

test('PC output that arrives in pieces is joined as it came, even when the end mark is split', async () => {
  const mesh = new Mesh('http://mesh.test', 'bot', 'secret') as unknown as MeshInternals
  const pcId = 'node//pc1'
  const output = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the end mark was never seen')), 1_000)
    mesh.commandWaiters.set(pcId, { resolve, reject, timer, buffer: '', endMark: '<<<SUPPORT-END-7>>>' })
  })
  for (const value of ['meet.google.co', 'm  did not resolve  True\r\n<<<SUPPORT-END', '-7>>>\r\n']) {
    mesh.deliverConsole({ action: 'msg', type: 'console', nodeid: pcId, value })
  }
  assert.equal(await output, 'meet.google.com  did not resolve  True')
})

test('a Mac command goes as a zsh script under a time limit, through the shell runner', async () => {
  const mesh = new Mesh('http://mesh.test', 'bot', 'secret')
  const internals = mesh as unknown as MeshInternals
  const sent: { type: number; cmds: string; runAsUser: number }[] = []
  internals.connect = async () => ({ send: (data: string) => void sent.push(JSON.parse(data)) })
  const script = `df -H / | awk '{ print $5 }'`
  const output = mesh.runShell('node//mac', script, { timeoutMs: 40_000 })
  await new Promise((resolve) => setImmediate(resolve))
  const [command] = sent
  assert.equal(command.type, 3)
  assert.equal(command.runAsUser, 0)
  const [wrapper, endLine] = command.cmds.split('\n')
  assert.match(wrapper, /^support_out=\$\(\/usr\/bin\/perl -e '.*setpgrp.*alarm \$ARGV\[0\].*' 30 "\$\(printf %s [A-Za-z0-9+\/=]+ \| \/usr\/bin\/base64 -D\)" 2>&1\)$/)
  assert.equal(Buffer.from(/printf %s ([A-Za-z0-9+\/=]+)/.exec(wrapper)![1], 'base64').toString('utf8'), script)
  const endMark = /^printf '%s\\n%s\\n' "\$support_out" '(.+)'$/.exec(endLine)![1]
  internals.deliverConsole({ action: 'msg', type: 'console', nodeid: 'node//mac', value: `59%\n${endMark}\n` })
  assert.equal(await output, '59%')
})

test('a Linux command goes as a bash script, sh where there is no bash, killed at the time limit and cut off from the agent input', async () => {
  const mesh = new Mesh('http://mesh.test', 'bot', 'secret')
  const internals = mesh as unknown as MeshInternals
  const sent: { type: number; cmds: string; runAsUser: number }[] = []
  internals.connect = async () => ({ send: (data: string) => void sent.push(JSON.parse(data)) })
  const script = `df -hP / | awk 'NR == 2 { print $5 }'`
  const output = mesh.runLinuxShell('node//linux', script, { timeoutMs: 40_000 })
  await new Promise((resolve) => setImmediate(resolve))
  const [command] = sent
  assert.equal(command.type, 3)
  assert.equal(command.runAsUser, 0)
  const lines = command.cmds.split('\n')
  assert.match(lines[1], /^support_sh=sh; command -v bash >\/dev\/null 2>&1 && support_sh=bash$/)
  assert.match(lines[2], /support_limit="timeout -s KILL 30"$/)
  assert.match(lines[3], /^support_out=\$\(\$support_limit "\$support_sh" -c "\$\(printf %s [A-Za-z0-9+\/=]+ \| base64 -d\)" 2>&1 <\/dev\/null\); support_code=\$\?$/)
  assert.equal(Buffer.from(/printf %s ([A-Za-z0-9+\/=]+)/.exec(lines[3])![1], 'base64').toString('utf8'), script)
  assert.match(lines[4], /command ran longer than 30s and was stopped/)
  const endMark = /^printf '%s\\n%s\\n' "\$support_out" '(.+)'$/.exec(lines[5])![1]
  internals.deliverConsole({ action: 'msg', type: 'console', nodeid: 'node//linux', value: `84%\n${endMark}\n` })
  assert.equal(await output, '84%')
})

test('a Linux agent is listed as a Linux computer, apart from Windows, Mac and Android agents', async () => {
  const mesh = new Mesh('http://mesh.test', 'bot', 'secret')
  const internals = mesh as unknown as MeshInternals
  const node = (id: string, agentId: number, osdesc: string) => ({ _id: id, name: id, osdesc, agent: { id: agentId } })
  internals.request = async () => ({
    nodes: {
      'mesh//test': [node('ubuntu', 6, 'Ubuntu 24.04.5 LTS'), node('pi', 26, 'Debian GNU/Linux 12'), node('windows', 4, 'Windows 11'), node('mac', 29, 'macOS 26.0'), node('phone', 14, 'Android 15')],
    },
  })
  const kinds = Object.fromEntries((await mesh.listDevices()).map((device) => [device.id, device.kind]))
  assert.deepEqual(kinds, { ubuntu: 'linux', pi: 'linux', windows: 'pc', mac: 'mac', phone: 'phone' })
})

test('a command the support server refuses for lack of a passkey fails at once instead of waiting for the time limit', async () => {
  const mesh = new Mesh('http://mesh.test', 'bot', 'secret')
  const internals = mesh as unknown as MeshInternals
  const sent: { action: string; responseid: string; grant?: unknown }[] = []
  internals.connect = async () => ({ send: (data: string) => void sent.push(JSON.parse(data)) })
  const started = Date.now()
  const pc = mesh.runPowershell('node//pc1', 'Get-Process')
  const phone = mesh.runOnPhone('node//phone1', 'support-lock')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(
    sent.map((command) => command.action),
    ['runcommands', 'msg'],
  )
  assert.ok(sent.every((command) => command.responseid && command.grant === undefined))
  internals.deliver({ action: 'runcommands', responseid: 'unrelated', result: 'OK' })
  for (const command of sent) internals.deliver({ action: command.action, responseid: command.responseid, result: 'Refused by the signed gate: no grant' })
  await assert.rejects(pc, /refused this command \(no grant\); it needs an operator's passkey/)
  await assert.rejects(phone, /refused this command/)
  assert.ok(Date.now() - started < 1_000)
})

test('an accepted command is not disturbed by the server acknowledging it', async () => {
  const mesh = new Mesh('http://mesh.test', 'bot', 'secret')
  const internals = mesh as unknown as MeshInternals
  const sent: { responseid: string; cmds: string }[] = []
  internals.connect = async () => ({ send: (data: string) => void sent.push(JSON.parse(data)) })
  const output = mesh.runPowershell('node//pc1', 'hostname', { grant: { grant: '{}', credentialId: 'c', authenticatorData: 'a', clientDataJSON: 'd', signature: 's' } })
  await new Promise((resolve) => setImmediate(resolve))
  internals.deliver({ action: 'runcommands', responseid: sent[0].responseid, result: 'OK' })
  const endMark = /"(<<<SUPPORT-END-\d+>>>)"/.exec(sent[0].cmds)![1]
  internals.deliverConsole({ action: 'msg', type: 'console', nodeid: 'node//pc1', value: `PC1\n${endMark}\n` })
  assert.equal(await output, 'PC1')
})

test('installers come from a web session the panel opens with its own account, renewed once when the server forgets it', async (t) => {
  const logins: string[] = []
  const downloads: string[] = []
  let session = 0
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/login') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        logins.push(body)
        session += 1
        res.writeHead(302, { location: '/', 'set-cookie': [`xid=s${session}; path=/; httponly`, `xid.sig=g${session}; path=/; httponly`, 'other=x; path=/'] }).end()
      })
      return
    }
    downloads.push(`${req.url} ${req.headers.cookie ?? ''}`)
    if (req.headers.cookie !== 'xid=s2; xid.sig=g2') return void res.writeHead(401).end()
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end('AGENT')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const mesh = new Mesh(url, 'support-bot', 'secret pass')
  const response = await mesh.download(`${url}/meshagents?id=4&meshid=pc`)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'AGENT')
  assert.deepEqual(logins, ['action=login&username=support-bot&password=secret+pass', 'action=login&username=support-bot&password=secret+pass'])
  assert.deepEqual(downloads, ['/meshagents?id=4&meshid=pc xid=s1; xid.sig=g1', '/meshagents?id=4&meshid=pc xid=s2; xid.sig=g2'])
  assert.equal((await mesh.download(`${url}/meshosxagent?id=10005&meshid=macs`)).status, 200)
  assert.equal(logins.length, 2)
})

test('a web login without a session cookie fails with the server answer and is tried again next time', async (t) => {
  let logins = 0
  const server = createServer((req, res) => {
    logins += 1
    res.writeHead(403).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const mesh = new Mesh(url, 'support-bot', 'secret')
  await assert.rejects(mesh.download(`${url}/meshagents?id=4&meshid=pc`), /refused the panel's web login \(403\)/)
  await assert.rejects(mesh.download(`${url}/meshagents?id=4&meshid=pc`), /web login/)
  assert.equal(logins, 2)
})
