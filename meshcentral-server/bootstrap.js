'use strict'

const fs = require('node:fs')
const path = require('node:path')

const BOT_RIGHTS = Number(process.env.MESH_BOT_RIGHTS || 13848088)
const BOT_SITE_RIGHTS = 64
const SCREEN_RIGHTS = Number(process.env.MESH_SCREEN_RIGHTS || 12586504)
const SCREEN_SITE_RIGHTS = 5184
const ASK_BEFORE_ANY_SESSION = 63
const ASK_ON_THE_PHONE = 127
const NOTIFY_WITHOUT_ASKING = 7
const READY_TIMEOUT_MS = 30 * 60_000
const REPLY_TIMEOUT_MS = 30_000
const TEST_GROUP = process.env.MESH_TEST_GROUP || 'Test devices'
const GUARD_GROUPS_FILE = 'guard-groups.json'
const GUARD_GROUPS_FILE_VERSION = 1

const GUARD_PAIRS = {
  mac: { open: process.env.MESH_MACS_GROUP || 'Macs', guarded: process.env.MESH_GUARDED_MACS_GROUP || 'Guarded Macs' },
  windows: { open: process.env.MESH_PC_GROUP || 'Windows PCs', guarded: process.env.MESH_GUARDED_PC_GROUP || 'Guarded Windows PCs' },
  linux: { open: process.env.MESH_LINUX_GROUP || 'Linux', guarded: process.env.MESH_GUARDED_LINUX_GROUP || 'Guarded Linux' },
}

const GROUPS = [
  { name: GUARD_PAIRS.windows.open, desc: 'Company Windows PCs', consent: ASK_BEFORE_ANY_SESSION, pin: { system: 'windows', side: 'open' } },
  {
    name: GUARD_PAIRS.windows.guarded,
    desc: 'Company Windows PCs with the access guard: the person approves each window with Windows Hello and the guard shows it near the clock, so remote sessions only notify',
    consent: NOTIFY_WITHOUT_ASKING,
    pin: { system: 'windows', side: 'guarded' },
  },
  { name: process.env.MESH_PHONE_GROUP || 'Android phones', desc: 'Company Android phones', consent: ASK_ON_THE_PHONE },
  { name: GUARD_PAIRS.mac.open, desc: 'Company Macs', consent: ASK_BEFORE_ANY_SESSION, pin: { system: 'mac', side: 'open' } },
  {
    name: GUARD_PAIRS.mac.guarded,
    desc: 'Company Macs with the access guard: the person approves each window and the guard shows it in the menu bar, so remote sessions only notify',
    consent: NOTIFY_WITHOUT_ASKING,
    pin: { system: 'mac', side: 'guarded' },
  },
  { name: GUARD_PAIRS.linux.open, desc: 'Company Linux computers', consent: ASK_BEFORE_ANY_SESSION, pin: { system: 'linux', side: 'open' } },
  {
    name: GUARD_PAIRS.linux.guarded,
    desc: 'Company Linux computers with the access guard: the person approves each window and the guard shows it on the screen, so remote sessions only notify',
    consent: NOTIFY_WITHOUT_ASKING,
    pin: { system: 'linux', side: 'guarded' },
  },
  {
    name: TEST_GROUP,
    desc: 'Test machines only: remote sessions notify but do not wait for someone to accept',
    consent: NOTIFY_WITHOUT_ASKING,
  },
]

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

function log(message) {
  console.log(`[bootstrap] ${message}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForServer(base) {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health.ashx`)
      if (response.ok) return
    } catch {}
    await sleep(5_000)
  }
  throw new Error('the server did not become ready in time')
}

function open(url) {
  const socket = new WebSocket(url)
  const waiting = new Map()
  let sequence = 0

  const session = {
    call(command, match = command.action) {
      const responseid = `bootstrap-${++sequence}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(responseid)
          reject(new Error(`no answer to ${command.action}`))
        }, REPLY_TIMEOUT_MS)
        waiting.set(responseid, { match, resolve, timer })
        socket.send(JSON.stringify({ ...command, responseid }))
      })
    },
    close() {
      socket.close()
    },
  }

  return new Promise((resolve, reject) => {
    socket.addEventListener('message', (event) => {
      const reply = JSON.parse(String(event.data))
      if (reply.action === 'userinfo') {
        resolve(session)
        return
      }
      if (reply.action === 'close') {
        reject(new Error(`the server refused the login (${reply.cause || 'no reason'})`))
        return
      }
      for (const [id, waiter] of waiting) {
        if (reply.responseid === id || (reply.responseid == null && reply.action === waiter.match)) {
          clearTimeout(waiter.timer)
          waiting.delete(id)
          waiter.resolve(reply)
          return
        }
      }
    })
    socket.addEventListener('error', () => reject(new Error('could not open the control channel')))
  })
}

function ensureOk(reply, what) {
  if (reply.result !== 'ok') throw new Error(`${what} failed: ${reply.result}`)
}

async function listGroups(session) {
  const reply = await session.call({ action: 'meshes' })
  return (reply.meshes || []).filter((mesh) => mesh.mtype === 2 && !mesh.deleted)
}

async function ensureLink(session, mesh, userId, rights, who) {
  const current = mesh.links && mesh.links[userId] ? mesh.links[userId].rights : null
  if (current === rights) return
  const added = await session.call({ action: 'addmeshuser', meshid: mesh._id, userid: userId, meshadmin: rights })
  if (added.failed) throw new Error(`giving ${who} its rights on ${mesh.name} failed: ${added.result}`)
  log(`${who} rights on "${mesh.name}" set to ${rights}`)
}

function guardGroupsFile(env) {
  if (env.GATE_GUARD_GROUPS_FILE) return env.GATE_GUARD_GROUPS_FILE
  const keysFile = env.GATE_KEYS_FILE || path.join(env.MESH_DATA_DIR || '/data', 'meshcentral-data', 'signed-gate-keys.json')
  return path.join(path.dirname(keysFile), GUARD_GROUPS_FILE)
}

function readPins(file) {
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
    return stored && typeof stored.pairs === 'object' && stored.pairs !== null ? stored.pairs : {}
  } catch {
    return {}
  }
}

function pinnedGroup(groups, name, previousId) {
  if (previousId && groups.some((group) => group._id === previousId)) return previousId
  const named = groups.filter((group) => group.name === name)
  return named.length === 1 ? named[0]._id : null
}

function guardPins(groups, previous, pairs = GUARD_PAIRS) {
  const pins = {}
  const problems = []
  for (const [system, pair] of Object.entries(pairs)) {
    const before = previous[system] || {}
    const open = pinnedGroup(groups, pair.open, before.open)
    const guarded = pinnedGroup(groups, pair.guarded, before.guarded)
    if (open && guarded && open !== guarded) pins[system] = { open, guarded }
    else if (groups.some((group) => group.name === pair.guarded)) {
      problems.push(`the ${system} guard pair stays unpinned: "${pair.open}" and "${pair.guarded}" must each be exactly one device group`)
    }
  }
  return { pins, problems }
}

function writePins(file, pins) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify({ v: GUARD_GROUPS_FILE_VERSION, pairs: pins }, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temporary, file)
}

async function ensureGroup(session, existing, group, botId, pinnedId) {
  let mesh = existing.find((candidate) => candidate._id === pinnedId) || existing.find((candidate) => candidate.name === group.name)
  if (!mesh) {
    const created = await session.call({
      action: 'createmesh',
      meshname: group.name,
      meshtype: 2,
      desc: group.desc,
      consent: group.consent,
    })
    ensureOk(created, `creating ${group.name}`)
    log(`created device group "${group.name}"`)
    mesh = { _id: created.meshid, name: group.name, consent: group.consent, links: created.links || {} }
  } else if (mesh.consent !== group.consent) {
    ensureOk(await session.call({ action: 'editmesh', meshid: mesh._id, consent: group.consent }), `consent on ${group.name}`)
    log(`device group "${group.name}" consent set to ${group.consent}`)
  }
  await ensureLink(session, mesh, botId, BOT_RIGHTS, 'the bot')
  return mesh
}

async function ensureSiteRights(session, userId, siteRights, who) {
  const reply = await session.call({ action: 'users' }, 'users')
  const account = (reply.users || []).find((user) => user._id === userId)
  if (!account) throw new Error(`the ${who} account ${userId} does not exist`)
  if ((account.siteadmin || 0) === siteRights) return
  ensureOk(await session.call({ action: 'edituser', id: userId, siteadmin: siteRights }), `locking the ${who} account`)
  log(`${who} account site rights set to ${siteRights}`)
}

async function verify(session, botId) {
  const groups = await listGroups(session)
  for (const group of GROUPS) {
    const mesh = groups.find((candidate) => candidate.name === group.name)
    const rights = mesh && mesh.links && mesh.links[botId] ? mesh.links[botId].rights : null
    if (rights !== BOT_RIGHTS) throw new Error(`"${group.name}" is not ready for the bot`)
  }
}

async function main() {
  const token = required('MESH_BOOTSTRAP_TOKEN')
  const botId = `user//${required('MESH_BOT_USER').toLowerCase()}`
  const screenId = `user//${required('MESH_SCREEN_USER').toLowerCase()}`
  const base = process.env.MESH_LOCAL_URL || 'http://127.0.0.1:4430'

  const pinsFile = guardGroupsFile(process.env)
  const previous = readPins(pinsFile)

  await waitForServer(base)
  const session = await open(`${base.replace(/^http/, 'ws')}/control.ashx?auth=${encodeURIComponent(token)}`)
  try {
    const existing = await listGroups(session)
    for (const group of GROUPS) {
      const pinnedId = group.pin && previous[group.pin.system] ? previous[group.pin.system][group.pin.side] : undefined
      const mesh = await ensureGroup(session, existing, group, botId, pinnedId)
      await ensureLink(session, mesh, screenId, SCREEN_RIGHTS, 'the screen viewer')
    }
    await ensureSiteRights(session, botId, BOT_SITE_RIGHTS, 'bot')
    await ensureSiteRights(session, screenId, SCREEN_SITE_RIGHTS, 'screen viewer')
    await verify(session, botId)
    log(`device groups ready: ${GROUPS.map((group) => group.name).join(', ')}`)
    const { pins, problems } = guardPins(await listGroups(session), previous)
    for (const problem of problems) log(problem)
    writePins(pinsFile, pins)
    log(`guard groups pinned: ${Object.keys(pins).join(', ') || 'none'}`)
  } finally {
    session.close()
  }
}

module.exports = { GROUPS, GUARD_PAIRS, guardGroupsFile, guardPins }

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(`[bootstrap] ${error.message}`)
      process.exit(1)
    },
  )
}
