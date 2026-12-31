import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Audit, listAudit } from '../audit.ts'
import type { Device, Mesh } from '../mesh.ts'
import { openStore } from '../store.ts'
import { buildTools, findDevice } from '../tools.ts'
import { DeviceActions, diskFromFacts, parseJsonOutput } from './actions.ts'
import { Approvals } from './approvals.ts'
import { PhoneCodes } from './android-provisioning.ts'
import { Enrollments, installerLink, linuxAgentLink, linuxTerminalCommand, pairingLink } from './enrollments.ts'
import { DownloadLinks } from './links.ts'
import { Fleet, diskFromInventory, healthOf, identityFromInventory, nodeIdFrom } from './fleet.ts'
import { HttpError, Router, guardMutation, operatorFrom, panelAdmins, proxySignature, proxySignatureKey, requireProxySignature } from './http.ts'
import { Jobs } from './jobs.ts'
import { createPerson, personChanges } from './people.ts'

async function freshStore() {
  return openStore(join(await mkdtemp(join(tmpdir(), 'panel-test-')), 'panel.db'))
}

function fakeMesh(devices: Device[]) {
  const mesh = {
    listDevices: async () => devices,
    lastConnects: async () => ({}),
    systemInfo: async () => null,
    listGroups: async () => [
      { id: 'mesh//pc$s', name: 'Windows PCs' },
      { id: 'mesh//phones', name: 'Android phones' },
      { id: 'mesh//macs', name: 'Macs' },
      { id: 'mesh//linux', name: 'Linux' },
      { id: 'mesh//test', name: 'Test devices' },
    ],
    inviteLink: async (group: string) => ({
      groupId: group === 'Windows PCs' ? 'mesh//pc$s' : group === 'Test devices' ? 'mesh//test' : group === 'Macs' ? 'mesh//macs' : group === 'Linux' ? 'mesh//linux' : 'mesh//phones',
      url: 'https://mesh.example:443/agentinvite?c=abc',
    }),
    agentCertificateHash: async () => 'HASH',
    download: (link: string) => fetch(link),
    runOnPhone: async () => '{"manufacturer":"samsung","model":"SM-A546E","androidVersion":"15","supportMode":"regular app"}',
  }
  return mesh as unknown as Mesh
}

const TEST_LINKS = { panelUrl: 'https://ti.example.com', links: new DownloadLinks(Buffer.alloc(32, 7)) }
const settle = () => new Promise((resolve) => setImmediate(resolve))

const device = (id: string, groupId: string, kind: Device['kind'] = 'pc'): Device => ({
  id,
  name: id.toUpperCase(),
  groupId,
  kind,
  owner: '',
  online: true,
  system: '',
  ip: '',
})

test('the audit trail cannot be changed or deleted', async () => {
  const store = await freshStore()
  await new Audit(store, 'panel').record({ operator: 'a@example.com', pc: 'PC', action: 'diagnostic: disk' })
  assert.throws(() => store.prepare("UPDATE audit_events SET action = 'x'").run(), /append-only/)
  assert.throws(() => store.prepare('DELETE FROM audit_events').run(), /append-only/)
  assert.equal(listAudit(store)[0].action, 'diagnostic: disk')
})

test('the phone pairing link carries the public host, the agent hash and the short group id', () => {
  assert.equal(pairingLink('https://devices.example.com', 'H$sh', 'mesh//Abc@d$e'), 'mc://devices.example.com,H$sh,Abc@d$e')
  assert.equal(pairingLink('https://localhost:4431/', 'H', 'mesh//g'), 'mc://localhost:4431,H,g')
})

test('a new device in the group waits for an operator to confirm its name, model and serial before it gets its name and person', async () => {
  const store = await freshStore()
  const devices = [device('node//old', 'mesh//pc$s')]
  const commands: string[] = []
  const mesh = Object.assign(fakeMesh(devices), {
    systemInfo: async (id: string) =>
      id === 'node//new' ? { hardware: { identifiers: { bios_serial: '7Q2XK93', chassis_manufacturer: 'Dell Inc.', product_name: 'Latitude 5440' } } } : null,
    runPowershell: async (id: string) => {
      commands.push(id)
      return ''
    },
  })
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))
  const caio = createPerson(store, { name: 'Ícaro Bellini', email: 'caio@example.com', area: 'Tecnologia' }, 'op@example.com')

  const started = await enrollments.start({ kind: 'pc', personId: caio.id, displayName: 'NB-CAIO-01' }, 'op@example.com')
  assert.equal(started.status, 'waiting')
  assert.equal(started.link.split('?')[0], `https://ti.example.com/install/${started.id}/x64`)
  assert.ok(TEST_LINKS.links.valid(`install:${started.id}`, new URL(started.link).searchParams.get('t')))
  assert.equal(TEST_LINKS.links.valid('install:another', new URL(started.link).searchParams.get('t')), false)
  assert.equal(started.command, null)

  devices.push(device('node//other-group', 'mesh//phones', 'phone'))
  assert.equal((await enrollments.get(started.id)).status, 'waiting')

  devices.push(device('node//new', 'mesh//pc$s'))
  const arrived = await enrollments.get(started.id)
  assert.equal(arrived.status, 'arrived')
  assert.equal(arrived.device?.id, 'node//new')
  assert.equal(arrived.device?.recognized, false)
  assert.equal(arrived.device?.person, null)
  assert.ok(listAudit(store).some((event) => event.action === 'device arrived' && event.deviceId === 'node//new'))
  await settle()
  const identified = await enrollments.get(started.id)
  assert.deepEqual(
    { name: identified.device?.meshName, model: identified.device?.model, serial: identified.device?.serial },
    { name: 'NODE//NEW', model: 'Dell Inc. Latitude 5440', serial: '7Q2XK93' },
  )
  assert.deepEqual(commands, [])

  const claimed = await enrollments.confirm(started.id, 'boss@example.com')
  assert.equal(claimed.status, 'claimed')
  assert.equal(claimed.device?.name, 'NB-CAIO-01')
  assert.equal(claimed.device?.person?.name, 'Ícaro Bellini')
  assert.equal(claimed.device?.state, 'in_use')
  assert.ok(listAudit(store).some((event) => event.action === 'device confirmed' && event.actor === 'boss@example.com' && event.detail === 'Ícaro Bellini'))
  await assert.rejects(enrollments.confirm(started.id, 'boss@example.com'), /already confirmed/)

  assert.equal(claimed.device?.test, false)

  const phone = await enrollments.start({ kind: 'phone' }, 'op@example.com')
  assert.match(phone.link, /^mc:\/\/ti\.example\.com\/pair\/[A-Za-z0-9_-]{43}$/)
  assert.doesNotMatch(phone.link, /phones|HASH/)
  assert.equal((await enrollments.get(phone.id)).status, 'waiting')

  await assert.rejects(enrollments.start({ kind: 'pc', test: true }, 'op@example.com'), /only an admin/)
  const testPc = await enrollments.start({ kind: 'pc', test: true }, 'admin@example.com', true)
  assert.equal(testPc.link.split('?')[0], `https://ti.example.com/install/${testPc.id}/x64`)
  assert.equal(installerLink('https://mesh.example', 'mesh//pc$s'), 'https://mesh.example/meshagents?id=4&meshid=pc%24s&installflags=0')
  devices.push(device('node//vm', 'mesh//test'))
  assert.equal((await enrollments.get(testPc.id)).status, 'arrived')
  const vm = await enrollments.confirm(testPc.id, 'admin@example.com')
  assert.equal(vm.device?.id, 'node//vm')
  assert.equal(vm.device?.test, true)
  assert.equal(vm.device?.state, 'in_stock')
})

test('when more new devices join a group than there are open enrollments, none is taken, so a stranger who knows the group cannot slip in', async () => {
  const store = await freshStore()
  const devices = [device('node//old', 'mesh//pc$s')]
  const fleet = new Fleet(fakeMesh(devices), store)
  const audit = new Audit(store, 'panel')
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(store, 'https://ti.example.com'))
  const started = await enrollments.start({ kind: 'pc', displayName: 'NB-ROSA-01' }, 'op@example.com')

  devices.push({ ...device('node//stranger', 'mesh//pc$s'), ip: '203.0.113.7' }, { ...device('node//real', 'mesh//pc$s'), ip: '198.51.100.20' })
  const held = await enrollments.get(started.id)
  assert.equal(held.status, 'waiting')
  assert.equal(held.device, null)
  const audited = listAudit(store).filter((event) => event.action === 'enrollment held: more new devices than open enrollments')
  assert.equal(audited.length, 1)
  assert.match(audited[0].detail ?? '', /NODE\/\/STRANGER 203\.0\.113\.7/)
  await enrollments.get(started.id)
  assert.equal(listAudit(store).filter((event) => event.action.startsWith('enrollment held')).length, 1)

})

test('two enrollments open in the same group take the two devices that arrive', async () => {
  const store = await freshStore()
  const devices = [device('node//old', 'mesh//pc$s')]
  const fleet = new Fleet(fakeMesh(devices), store)
  const enrollments = new Enrollments(fleet, new Audit(store, 'panel'), { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(store, 'https://ti.example.com'))
  const first = await enrollments.start({ kind: 'pc', displayName: 'NB-ROSA-01' }, 'op@example.com')
  const second = await enrollments.start({ kind: 'pc', displayName: 'NB-LEO-01' }, 'op2@example.com')

  devices.push(device('node//rosa', 'mesh//pc$s'), device('node//leo', 'mesh//pc$s'))
  assert.equal((await enrollments.get(first.id)).status, 'arrived')
  assert.equal((await enrollments.get(second.id)).status, 'arrived')
  assert.equal(listAudit(store).filter((event) => event.action.startsWith('enrollment held')).length, 0)
})

test('a new QR for the same operator and group expires the earlier one, so the device lands on the screen being watched', async () => {
  const store = await freshStore()
  const devices = [device('node//old-phone', 'mesh//phones', 'phone')]
  const fleet = new Fleet(fakeMesh(devices), store)
  const audit = new Audit(store, 'panel')
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))

  const first = await enrollments.start({ kind: 'phone' }, 'op@example.com')
  const second = await enrollments.start({ kind: 'phone' }, 'op@example.com')
  assert.equal((await enrollments.get(first.id)).status, 'expired')
  assert.equal((await enrollments.get(second.id)).status, 'waiting')

  devices.push(device('node//new-phone', 'mesh//phones', 'phone'))
  const claimed = await enrollments.get(second.id)
  assert.equal(claimed.status, 'arrived')
  assert.equal(claimed.device?.id, 'node//new-phone')
  await settle()
  const phone = await enrollments.get(second.id)
  assert.deepEqual({ model: phone.device?.model, serial: phone.device?.serial }, { model: 'samsung SM-A546E', serial: null })
  assert.equal((await enrollments.get(first.id)).status, 'expired')

  const otherKind = await enrollments.start({ kind: 'pc' }, 'op@example.com')
  const otherOperator = await enrollments.start({ kind: 'phone' }, 'other@example.com')
  assert.equal((await enrollments.get(otherKind.id)).status, 'waiting')
  assert.equal((await enrollments.get(otherOperator.id)).status, 'waiting')
})

test('a Mac enrolls with the universal installer and shows as a Mac in its group', async () => {
  const store = await freshStore()
  const devices: Device[] = []
  const fleet = new Fleet(fakeMesh(devices), store)
  const audit = new Audit(store, 'panel')
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))

  const started = await enrollments.start({ kind: 'mac', displayName: 'MacBook-CAIO' }, 'op@example.com')
  assert.equal(started.status, 'waiting')
  assert.equal(started.link.split('?')[0], `https://ti.example.com/install/${started.id}/mac`)
  assert.equal(installerLink('https://mesh.example', 'mesh//macs', 'mac'), 'https://mesh.example/meshosxagent?id=10005&meshid=macs&installflags=0')
  assert.equal(started.command, null)

  devices.push({ id: 'node//mac', name: 'NODE//MAC', groupId: 'mesh//macs', kind: 'pc', owner: '', online: true, system: '', ip: '' })
  const arrived = await enrollments.get(started.id)
  assert.equal(arrived.status, 'arrived')
  assert.equal(arrived.device?.kind, 'mac')
  const claimed = await enrollments.confirm(started.id, 'op@example.com')
  assert.equal(claimed.status, 'claimed')
  assert.equal(claimed.device?.id, 'node//mac')
  assert.equal(claimed.device?.kind, 'mac')
  assert.equal(claimed.device?.name, 'MacBook-CAIO')
})

test('the person downloads the agent from the panel only with the one-hour link of their enrollment', async (t) => {
  const store = await freshStore()
  const fleet = new Fleet(fakeMesh([]), store)
  const enrollments = new Enrollments(fleet, new Audit(store, 'panel'), { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))
  const asked: string[] = []
  const server = createServer((req, res) => {
    asked.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end('AGENT')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const meshUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const linux = await enrollments.start({ kind: 'linux' }, 'op@example.com')
  const pc = await enrollments.start({ kind: 'pc' }, 'op@example.com')
  const token = new URL(linux.link).searchParams.get('t')
  const got = await enrollments.publicInstaller(linux.id, 'linux-arm64', token, meshUrl)
  assert.equal(got.filename, 'meshagent')
  assert.equal(Buffer.concat(await got.body.toArray()).toString(), 'AGENT')
  assert.deepEqual(asked, ['/meshagents?id=linux&installflags=0&meshinstall=26'])
  await assert.rejects(enrollments.publicInstaller(linux.id, 'linux-arm64', null, meshUrl), /not found/)
  await assert.rejects(enrollments.publicInstaller(pc.id, 'x64', token, meshUrl), /not found/)
  await assert.rejects(enrollments.publicInstaller(linux.id, 'x64', token, meshUrl), /enrollment not found/)
  await assert.rejects(enrollments.publicInstaller(linux.id, '../x64', token, meshUrl), /not found/)
  assert.equal(asked.length, 1)
})

test('a Linux computer enrolls with a Terminal command that installs the agent of its group as a service, and shows as Linux', async () => {
  const store = await freshStore()
  const devices: Device[] = []
  const fleet = new Fleet(fakeMesh(devices), store)
  const audit = new Audit(store, 'panel')
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))

  const started = await enrollments.start({ kind: 'linux', displayName: 'NB-CAIO-LINUX' }, 'op@example.com')
  assert.equal(started.status, 'waiting')
  assert.equal(started.kind, 'linux')
  const token = /\?t=([0-9]+\.[A-Za-z0-9_-]{43})"/.exec(started.command ?? '')?.[1] ?? null
  assert.ok(TEST_LINKS.links.valid(`install:${started.id}`, token))
  assert.equal(
    started.command,
    'cd "$(mktemp -d)" && case "$(uname -m)" in aarch64|arm64) a=arm64;; armv7l|armv6l) a=arm;; *) a=x64;; esac && ' +
      `u="https://ti.example.com/install/${started.id}/linux-$a?t=${token}" && (wget -qO meshagent "$u" || curl -fsSLo meshagent "$u") && ` +
      'chmod +x meshagent && sudo ./meshagent -install',
  )
  assert.doesNotMatch(started.command ?? '', /meshagents|mesh\.example/)
  assert.match(linuxTerminalCommand('https://ti.example.com/$(x)', 'id', 'tok'), /u="https:\/\/ti\.example\.com\/%24\(x\)\/install\/id\/linux-\$a\?t=tok"/)
  assert.equal(linuxAgentLink('http://mesh', 'mesh//A$b@c', 'arm64'), 'http://mesh/meshagents?id=A%24b%40c&installflags=0&meshinstall=26')

  devices.push({ id: 'node//linux', name: 'ubuntu-caio', groupId: 'mesh//linux', kind: 'pc', owner: '', online: true, system: 'Ubuntu 24.04.5 LTS', ip: '' })
  const arrived = await enrollments.get(started.id)
  assert.equal(arrived.status, 'arrived')
  assert.equal(arrived.device?.kind, 'linux')
  const claimed = await enrollments.confirm(started.id, 'op@example.com')
  assert.equal(claimed.status, 'claimed')
  assert.equal(claimed.device?.kind, 'linux')
  assert.equal(claimed.device?.name, 'NB-CAIO-LINUX')
  assert.equal(claimed.device?.system, 'Ubuntu 24.04.5 LTS')
})

test('a computer whose inventory reaches the server after it arrived still gets its model and serial read', async () => {
  const store = await freshStore()
  const devices: Device[] = []
  let inventory: { hardware: Record<string, unknown> } | null = null
  const mesh = Object.assign(fakeMesh(devices), { systemInfo: async () => inventory })
  const fleet = new Fleet(mesh, store)
  const enrollments = new Enrollments(fleet, new Audit(store, 'panel'), { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))
  const started = await enrollments.start({ kind: 'linux' }, 'op@example.com')
  devices.push({ id: 'node//late', name: 'ubuntu', groupId: 'mesh//linux', kind: 'linux', owner: '', online: true, system: 'Ubuntu 24.04.5 LTS', ip: '' })
  await enrollments.get(started.id)
  await settle()
  assert.equal((await enrollments.get(started.id)).device?.serial, null)

  inventory = { hardware: { identifiers: { bios_serial: 'PF3ABC12', board_vendor: 'LENOVO', product_name: '21HD' } } }
  ;(enrollments as unknown as { identifyTriedAt: Map<string, number> }).identifyTriedAt.clear()
  await enrollments.get(started.id)
  await settle()
  const read = await enrollments.get(started.id)
  assert.equal(read.device?.serial, 'PF3ABC12')
  assert.equal(read.device?.model, 'LENOVO 21HD')
})

test('health turns bad at 90% disk and at 15% battery without charging', () => {
  const at = new Date().toISOString()
  assert.equal(healthOf('pc', { disk: { value: { usedPercent: 96 }, at } })?.level, 'bad')
  assert.equal(healthOf('pc', { disk: { value: { usedPercent: 80 }, at } })?.level, 'warn')
  assert.equal(healthOf('pc', {}), null)
  assert.equal(healthOf('phone', { battery: { value: { percent: 10, status: 'discharging' }, at } })?.level, 'bad')
  assert.equal(healthOf('phone', { battery: { value: { percent: 10, status: 'charging' }, at } })?.level, 'ok')
})

test('disk usage comes from the inventory or from the PC summary', () => {
  const gb = 1024 ** 3
  assert.deepEqual(diskFromInventory({ windows: { volumes: { D: { size: 100 * gb, sizeremaining: 50 * gb }, C: { size: 200 * gb, sizeremaining: 20 * gb } } } }), {
    drive: 'C:',
    totalGB: 200,
    freeGB: 20,
    usedPercent: 90,
  })
  assert.equal(diskFromInventory({}), null)
  assert.deepEqual(parseJsonOutput('noise {"diskTotalGB":100,"diskFreeGB":25} tail'), { diskTotalGB: 100, diskFreeGB: 25 })
  assert.equal(parseJsonOutput('no json'), null)
  assert.equal(diskFromFacts({ diskTotalGB: 100, diskFreeGB: 25 })?.usedPercent, 75)
})

test('a change needs the panel header and the same origin', () => {
  const request = (headers: Record<string, string>, method = 'POST') => ({ method, headers }) as unknown as IncomingMessage
  assert.doesNotThrow(() => guardMutation(request({}, 'GET')))
  assert.throws(() => guardMutation(request({ host: 'it.example.com' })), HttpError)
  assert.doesNotThrow(() => guardMutation(request({ host: 'it.example.com', 'x-requested-with': 'panel', origin: 'https://it.example.com' })))
  assert.throws(() => guardMutation(request({ host: 'it.example.com', 'x-requested-with': 'panel', origin: 'https://evil.example' })), /cross-site/)
})

test('a device page answers whether its id comes whole, without the prefix, or with the slashes the login proxy folded', async () => {
  const router = new Router().on('GET', '/api/devices/:id', ({ params }) => ({ id: nodeIdFrom(params.id) }))
  const signedIn = { method: 'GET', headers: { 'x-forwarded-email': 'a@example.com' } } as unknown as IncomingMessage
  for (const path of ['/api/devices/node%2F%2FAb%40c%24d', '/api/devices/Ab%40c%24d', '/api/devices/node/Ab%40c%24d']) {
    let sent = ''
    const res = { headersSent: false, writeHead: () => ({ end: (body: string) => (sent = body) }) } as unknown as ServerResponse
    await router.handle(signedIn, res, new URL(path, 'https://it.example.com'))
    assert.deepEqual(JSON.parse(sent), { id: 'node//Ab@c$d' }, path)
  }
})

test('an AI approval waits for an operator and records who decided', async () => {
  const store = await freshStore()
  const approvals = new Approvals(store)
  const jobs = new Jobs()
  let decision: { approved: boolean; by?: string } | undefined
  const job = jobs.start('ai', 'node//pc', 'op@example.com', async (control) => {
    decision = await approvals.request({ pc: 'PC', deviceId: 'node//pc', command: 'Remove-Item x', reason: 'clean' }, 'op@example.com', { source: 'panel', job: control.job })
    return 'done'
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(job.status, 'waiting')
  const [pending] = approvals.pending()
  assert.equal(pending.command, 'Remove-Item x')
  approvals.decide(pending.id, true, 'boss@example.com')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(decision, { approved: true, by: 'boss@example.com' })
  assert.throws(() => approvals.decide(pending.id, false, 'late@example.com'), /already closed/)
  const row = store.prepare('SELECT status, decided_by FROM approvals WHERE id = ?').get(pending.id) as { status: string; decided_by: string }
  assert.deepEqual({ ...row }, { status: 'approved', decided_by: 'boss@example.com' })
})

test('a device that joins outside an enrollment window waits for an operator before anyone acts on it', async () => {
  const store = await freshStore()
  const devices = [device('node//first', 'mesh//pc$s')]
  const fleet = new Fleet(fakeMesh(devices), store)
  const audit = new Audit(store, 'panel')
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))
  const started = await enrollments.start({ kind: 'pc' }, 'op@example.com')
  devices.push(device('node//claimed', 'mesh//pc$s'))
  assert.equal((await enrollments.get(started.id)).device?.id, 'node//claimed')
  await enrollments.confirm(started.id, 'op@example.com')
  devices.push(device('node//stranger', 'mesh//pc$s'))
  await enrollments.claimWaiting()

  const list = await fleet.list()
  assert.equal(list.find((d) => d.id === 'node//claimed')?.recognized, true)
  assert.equal(list.find((d) => d.id === 'node//stranger')?.recognized, false)
  assert.equal(list.find((d) => d.id === 'node//first')?.recognized, false)

  const ctx = { mesh: fleet.mesh, audit, operator: 'U1', isRecognized: (id: string) => fleet.isRecognized(id) }
  assert.match(String(await findDevice(ctx, 'NODE//STRANGER', 'pc')), /not recognized/)
  assert.deepEqual(await findDevice(ctx, 'NODE//CLAIMED', 'pc'), { id: 'node//claimed', name: 'NODE//CLAIMED', kind: 'pc' })

  const actions = new DeviceActions(fleet, new Jobs(), audit)
  await assert.rejects(actions.diagnose('node//stranger', 'op@example.com'), /confirm who this device belongs to/)

  fleet.confirm('node//stranger', null, 'NB-TESTE', 'op@example.com')
  assert.equal((await fleet.get('node//stranger')).recognized, true)
  assert.equal((await fleet.get('node//stranger')).name, 'NB-TESTE')
})

test('the AI asked from a PC page reaches only that PC, and runs its command there right away', async () => {
  const store = await freshStore()
  const ran: string[] = []
  const devices = [device('node//page', 'mesh//pc$s'), device('node//other', 'mesh//pc$s')]
  const mesh = Object.assign(fakeMesh(devices), {
    runPowershell: async (id: string) => {
      ran.push(id)
      return 'ok'
    },
  })
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  fleet.confirm('node//page', null, 'NB-PAGINA', 'op@example.com')
  fleet.confirm('node//other', null, 'NB-OUTRO', 'op@example.com')

  let tools: ReturnType<typeof buildTools> | undefined
  let finish: (answer: string) => void = () => undefined
  const actions = new DeviceActions(fleet, new Jobs(), audit, async (ctx) => {
    tools = buildTools(ctx)
    return new Promise<string>((resolve) => (finish = resolve))
  })
  await actions.ask('node//page', 'op@example.com', 'o PC está lento')
  await new Promise((resolve) => setImmediate(resolve))
  const call = { toolCallId: 't', messages: [] }

  assert.doesNotMatch(String(await tools!.list_pcs.execute!({}, call)), /NB-OUTRO/)
  assert.match(String(await tools!.run_command.execute!({ pc: 'NB-OUTRO', command: 'Remove-Item x', reason: 'r' }, call)), /No PC matches/)
  assert.deepEqual(ran, [])

  assert.match(String(await tools!.run_command.execute!({ pc: 'NB-PAGINA', command: 'Get-Process', reason: 'ver o que pesa' }, call)), /^Ran on NB-PAGINA:\nok$/)
  finish('pronto')
  assert.deepEqual(ran, ['node//page'])
  const entry = listAudit(store).find((event) => event.action === 'command run by the AI')
  assert.deepEqual({ device: entry?.deviceName, detail: entry?.detail }, { device: 'NB-PAGINA', detail: 'ver o que pesa\nGet-Process' })
})

test('the operator signature travels with every command of a diagnosis and of an AI request from the panel', async () => {
  const store = await freshStore()
  const grant = { grant: '{"v":1}', credentialId: 'cred', authenticatorData: 'a', clientDataJSON: 'c', signature: 's' }
  const sent: { id: string; grant: unknown }[] = []
  const devices = [device('node//page', 'mesh//pc$s')]
  const mesh = Object.assign(fakeMesh(devices), {
    runPowershell: async (id: string, _script: string, options: { grant?: unknown } = {}) => {
      sent.push({ id, grant: options.grant ?? null })
      return '{}'
    },
  })
  const fleet = new Fleet(mesh, store)
  fleet.confirm('node//page', null, 'NB-PAGINA', 'op@example.com')
  let tools: ReturnType<typeof buildTools> | undefined
  let finish: (answer: string) => void = () => undefined
  const actions = new DeviceActions(fleet, new Jobs(), new Audit(store, 'panel'), async (ctx) => {
    tools = buildTools(ctx)
    return new Promise<string>((resolve) => (finish = resolve))
  })

  const diagnosis = await actions.diagnose('node//page', 'op@example.com', grant)
  for (let i = 0; i < 50 && diagnosis.status === 'running'; i++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(sent.length > 1)
  assert.ok(sent.every((command) => command.grant === grant))

  sent.length = 0
  await actions.ask('node//page', 'op@example.com', 'o PC está lento', grant)
  await new Promise((resolve) => setImmediate(resolve))
  await tools!.run_command.execute!({ pc: 'NB-PAGINA', command: 'Get-Process', reason: 'ver' }, { toolCallId: 't', messages: [] })
  finish('pronto')
  assert.deepEqual(sent, [{ id: 'node//page', grant }])
})

test('only the emails in PANEL_ADMINS are admins, whatever the case the login proxy sends', () => {
  assert.deepEqual([...panelAdmins(' Chefe@example.com, ,outra@example.com ')], ['chefe@example.com', 'outra@example.com'])
  assert.equal(panelAdmins(undefined).size, 0)
  const previous = process.env.PANEL_ADMINS
  process.env.PANEL_ADMINS = 'chefe@example.com'
  try {
    const signedIn = (email: string) => ({ headers: { 'x-forwarded-email': email } }) as unknown as IncomingMessage
    assert.equal(operatorFrom(signedIn('CHEFE@example.com')).admin, true)
    assert.equal(operatorFrom(signedIn('op@example.com')).admin, false)
  } finally {
    if (previous === undefined) delete process.env.PANEL_ADMINS
    else process.env.PANEL_ADMINS = previous
  }
})

test('an operator who does not recognize the device that arrived sends it away, and the enrollment waits for the right one', async () => {
  const store = await freshStore()
  const devices: Device[] = []
  const fleet = new Fleet(fakeMesh(devices), store)
  const audit = new Audit(store, 'panel')
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://mesh.example', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))
  const started = await enrollments.start({ kind: 'pc', displayName: 'NB-CERTO' }, 'op@example.com')

  devices.push(device('node//intruder', 'mesh//pc$s'))
  assert.equal((await enrollments.get(started.id)).status, 'arrived')
  const actions = new DeviceActions(fleet, new Jobs(), audit)
  await assert.rejects(actions.diagnose('node//intruder', 'op@example.com'), /confirm who this device belongs to/)

  const back = await enrollments.refuse(started.id, 'op@example.com')
  assert.equal(back.status, 'waiting')
  assert.equal(back.device, null)
  assert.ok(listAudit(store).some((event) => event.action === 'device refused at enrollment' && event.deviceId === 'node//intruder'))

  devices.push(device('node//right', 'mesh//pc$s'))
  const arrived = await enrollments.get(started.id)
  assert.equal(arrived.device?.id, 'node//right')
  const confirmed = await enrollments.confirm(started.id, 'op@example.com')
  assert.equal(confirmed.device?.name, 'NB-CERTO')
  assert.equal((await fleet.get('node//intruder')).recognized, false)
  await assert.rejects(enrollments.refuse(started.id, 'op@example.com'), /already confirmed/)
})

test('a Mac is identified by the serial and model MeshCentral keeps in its inventory', () => {
  assert.deepEqual(identityFromInventory({ identifiers: { board_serial: 'C02XK1ABJG5H', board_vendor: 'Apple Inc.', board_name: 'MacBookPro18,3' } }), {
    serial: 'C02XK1ABJG5H',
    manufacturer: 'Apple Inc.',
    model: 'MacBookPro18,3',
  })
  assert.equal(identityFromInventory({}), null)
})

test('with APPROVAL_FORBID_SELF on, whoever asked cannot approve, by email or by Slack, but can still reject', async () => {
  const store = await freshStore()
  createPerson(store, { name: 'Heitor Vilela', email: 'lucas@example.com', slackId: 'UOPA' }, 'op@example.com')
  const strict = new Approvals(store, true)
  const ask = (by: string) => strict.request({ pc: 'PC', deviceId: 'node//pc', command: 'x', reason: 'r' }, by, { source: 'panel' })

  void ask('lucas@example.com')
  const [fromPanel] = strict.pending()
  assert.throws(() => strict.decide(fromPanel.id, true, '<@UOPA>'), /cannot approve/)
  assert.throws(() => strict.decide(fromPanel.id, true, 'Lucas@example.com'), /cannot approve/)
  strict.decide(fromPanel.id, false, 'lucas@example.com')

  void ask('UOPA')
  const [fromSlack] = strict.pending()
  assert.throws(() => strict.decide(fromSlack.id, true, 'lucas@example.com'), /cannot approve/)
  strict.decide(fromSlack.id, true, 'boss@example.com')

  const relaxed = new Approvals(store, false)
  void relaxed.request({ pc: 'PC', deviceId: 'node//pc', command: 'x', reason: 'r' }, 'lucas@example.com', { source: 'panel' })
  const [own] = relaxed.pending()
  assert.equal(relaxed.decide(own.id, true, 'lucas@example.com').id, own.id)
})

test('a person edit lands in the Registro with what changed', async () => {
  const before = { id: 1, name: 'Alba Moreau', email: 'ana@example.com', slackId: null, area: 'RH', role: null, status: 'active' as const, joinedOn: null, lastDay: null }
  assert.deepEqual(personChanges(before, { ...before, slackId: 'U123', area: 'RH' }), ['slackId: — → U123'])
  assert.deepEqual(personChanges(before, before), [])
})

test('PANEL_DEV_OPERATOR names nobody in production', () => {
  const saved = { env: process.env.NODE_ENV, dev: process.env.PANEL_DEV_OPERATOR }
  process.env.PANEL_DEV_OPERATOR = 'dev@example.com'
  try {
    const anonymous = { headers: {} } as unknown as IncomingMessage
    process.env.NODE_ENV = 'development'
    assert.equal(operatorFrom(anonymous).email, 'dev@example.com')
    process.env.NODE_ENV = 'production'
    assert.throws(() => operatorFrom(anonymous), /not signed in/)
  } finally {
    if (saved.env === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = saved.env
    if (saved.dev === undefined) delete process.env.PANEL_DEV_OPERATOR
    else process.env.PANEL_DEV_OPERATOR = saved.dev
  }
})

const signedByProxy = () =>
  ({
    method: 'POST',
    url: '/aberto?x=1',
    headers: { 'content-type': 'application/json', 'gap-signature': 'sha256 2z9yimSRfo2WXzIw2Bpz5OfYw8cMCREOsvKaIB+V5rE=' },
    headersDistinct: {
      host: ['127.0.0.1:18180'],
      'user-agent': ['teste'],
      'content-length': ['19'],
      accept: ['*/*'],
      'content-type': ['application/json'],
      'gap-auth': [''],
      'gap-signature': ['sha256 2z9yimSRfo2WXzIw2Bpz5OfYw8cMCREOsvKaIB+V5rE='],
      'x-forwarded-for': ['127.0.0.1'],
      'accept-encoding': ['gzip'],
    } as Record<string, string[]>,
  }) as unknown as IncomingMessage

test('a request signed by oauth2-proxy v7.15.5 passes, and the same request with another body or operator does not', () => {
  const body = Buffer.from('{"pedido":"ação"}')
  assert.doesNotThrow(() => requireProxySignature(signedByProxy(), body, 'chave-local-de-teste'))
  assert.throws(() => requireProxySignature(signedByProxy(), Buffer.from('{"pedido":"outra"}'), 'chave-local-de-teste'), /not signed in/)
  assert.throws(() => requireProxySignature(signedByProxy(), body, 'outra-chave'), /not signed in/)
  const forged = signedByProxy()
  forged.headersDistinct['x-forwarded-email'] = ['mallory@example.com']
  assert.throws(() => requireProxySignature(forged, body, 'chave-local-de-teste'), /not signed in/)
})

test('with the proxy key set, a request that skips the login proxy is refused even if it names an admin', async () => {
  const previous = process.env.PANEL_PROXY_SIGNATURE_KEY
  process.env.PANEL_PROXY_SIGNATURE_KEY = 'sha256:chave-local-de-teste'
  try {
    const router = new Router().on('GET', '/api/me', ({ operator }) => operator)
    const call = async (headers: Record<string, string>) => {
      let status = 0
      let sent = ''
      const res = {
        headersSent: false,
        writeHead: (code: number) => {
          status = code
          return { end: (body: string) => (sent = body) }
        },
      } as unknown as ServerResponse
      const distinct = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value]]))
      const req = { method: 'GET', url: '/api/me', headers, headersDistinct: distinct } as unknown as IncomingMessage
      if (headers['x-sign'] === 'yes') {
        delete distinct['x-sign']
        headers['gap-signature'] = proxySignature(req, Buffer.alloc(0), 'chave-local-de-teste')
      }
      await router.handle(req, res, new URL('/api/me', 'https://it.example.com'))
      return { status, sent }
    }
    assert.equal((await call({ 'x-forwarded-email': 'mallory@example.com' })).status, 401)
    assert.equal((await call({ 'x-forwarded-email': 'mallory@example.com', 'gap-signature': 'sha256 AAAA' })).status, 401)
    const signed = await call({ 'x-forwarded-email': 'op@example.com', 'x-sign': 'yes' })
    assert.equal(signed.status, 200)
    assert.equal(JSON.parse(signed.sent).email, 'op@example.com')
  } finally {
    if (previous === undefined) delete process.env.PANEL_PROXY_SIGNATURE_KEY
    else process.env.PANEL_PROXY_SIGNATURE_KEY = previous
  }
})

test('the proxy key is read in the same sha256:<key> form the proxy takes', () => {
  assert.equal(proxySignatureKey(undefined), null)
  assert.equal(proxySignatureKey('sha256:abc:def'), 'abc:def')
  assert.throws(() => proxySignatureKey('abc'), /sha256:<key>/)
  assert.throws(() => proxySignatureKey('sha1:abc'), /sha256:<key>/)
})
