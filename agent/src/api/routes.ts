import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { z } from 'zod'
import { OPERATORS, botReaches } from '../audience.ts'
import type { Audit } from '../audit.ts'
import type { Store } from '../store.ts'
import { type Terms, termSettingsInput } from '../terms.ts'
import { type DeviceActions, appsInput, askInput, noticeInput, phoneActionInput } from './actions.ts'
import { type AndroidProvisioning, provisioningDetail } from './android-provisioning.ts'
import { androidAppLink, hasFile, sendAndroidApp } from './downloads.ts'
import type { Approvals } from './approvals.ts'
import { type Enrollments, enrollmentInput } from './enrollments.ts'
import { type Fleet, type PanelDevice, nodeIdFrom } from './fleet.ts'
import {
  GRANT_SCOPE,
  GuardInstaller,
  type GuardKind,
  type GuardPackages,
  type GuardRequestView,
  type GuardRootKey,
  type GuardSystem,
  type Guards,
  type InstallPlan,
  guardSystemOf,
  moveGuardGroup,
} from './guard.ts'
import { HttpError, Router, parse } from './http.ts'
import { type GrantScope, type Passkeys, SESSION_COOKIE, type SignedGrant, sessionCookie, sessionTokenFrom, signedGrantInput } from './passkeys.ts'
import type { ScreenTickets } from './screen.ts'
import type { DownloadLinks } from './links.ts'
import { type Inventory, createItemInput, handOverInput, itemInput, stateInput } from './inventory.ts'
import { personTimeline } from './history.ts'
import { IMPORT_BODY_BYTES, InventoryImport, columnsInput, importInput } from './inventory-import.ts'
import { EquipmentImport, equipmentInput } from './equipment-import.ts'
import { complaintsInput } from './replacement.ts'
import type { Jobs } from './jobs.ts'
import { me, namedAudit, overview } from './overview.ts'
import { Parts, partInput } from './parts.ts'
import {
  createPerson,
  displayNameFor,
  findPerson,
  listAllPeople,
  listPeople,
  offboardInput,
  offboardPerson,
  offboardable,
  personChanges,
  personInput,
  reinstatePerson,
  settleDepartures,
  updatePerson,
} from './people.ts'
import { deviceRulesInput, readDeviceRules, saveDeviceRules } from './device-rules.ts'
import { operatorRoster } from './operators.ts'
import { localDay } from '../zone.ts'

export type Services = {
  store: Store
  fleet: Fleet
  enrollments: Enrollments
  actions: DeviceActions
  approvals: Approvals
  inventory: Inventory
  terms: Terms
  jobs: Jobs
  audit: Audit
  passkeys: Passkeys
  screenTickets: ScreenTickets
  guards: Guards
  guardPackages: GuardPackages
  guardRootKeys: () => Promise<GuardRootKey[] | null>
  guardInstalls?: Record<GuardSystem, boolean>
  meshUrl: string
  panelUrl: string
  androidApp: string
  provisioning: AndroidProvisioning
  links: DownloadLinks
}

export const GUARD_INSTALL_DETAIL = 'guard install'
export const GUARD_FORGET_DETAIL = 'guard forget'
export const GUARD_OUTSIDE =
  'the access guard is installed, but the computer is outside the guarded group, so the support server would ask for its own consent and the screen would time out; install the guard again to move it back'

export function ownerDetail(personId: number | null): string {
  return `owner:${personId ?? 'stock'}`
}

export function identityDetail(personId: number, email: string | null, slackId: string | null): string {
  return `identity:${personId}:${email ?? ''}:${slackId ?? ''}`
}

const identityFields = personInput.pick({ email: true, slackId: true })
const identityGrantInput = z.object({ grant: signedGrantInput.optional() })

const assignInput = z.object({ personId: z.number().int().positive().nullable() })
const renameInput = z.object({ name: z.string().trim().max(80) })
const confirmInput = z.object({ personId: z.number().int().positive().nullable(), name: z.string().trim().max(80) })
const decisionInput = z.object({ approve: z.boolean() })
const registerInput = z.object({ label: z.string().trim().min(1).max(60), response: z.looseObject({ id: z.string().min(1).max(1_400) }) })
const loginInput = z.object({ response: z.looseObject({ id: z.string().min(1).max(1_400) }) })
const grantRequestInput = z.union([
  z.object({ scope: z.literal('device'), deviceId: z.string().min(1).max(300), detail: z.string().trim().min(1).max(300) }),
  z.object({ scope: z.literal('screen'), deviceId: z.string().min(1).max(300) }),
  z.object({ scope: z.literal('enroll'), group: z.enum(['phone', 'test']) }),
  z.object({ scope: z.literal('key'), approve: z.string().min(1).max(1_400) }),
  z.object({ scope: z.literal('key'), revoke: z.string().min(1).max(1_400) }),
  z.object({ scope: z.literal('identity'), personId: z.number().int().positive() }).extend(identityFields.shape),
])
const keyDecisionInput = z.object({ grant: signedGrantInput })
const managedEnrollmentInput = z.object({ grant: signedGrantInput.optional() })
const actionGrantInput = z.object({
  grant: signedGrantInput.optional(),
  guardRequest: z.uuid().optional(),
  reason: z.string().trim().max(200).optional(),
})
const archInput = z.enum(['x64', 'x86', 'arm64', 'mac']).catch('x64')

function personId(raw: string): number {
  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'person not found')
  return id
}

function itemId(raw: string): number {
  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'item not found')
  return id
}

function importId(raw: string): number {
  const id = Number(raw)
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'import not found')
  return id
}

export function buildApi(services: Services): Router {
  const {
    store,
    fleet,
    enrollments,
    actions,
    approvals,
    inventory,
    terms,
    jobs,
    audit,
    passkeys,
    screenTickets,
    guards,
    guardPackages,
    guardRootKeys,
    guardInstalls,
    meshUrl,
    panelUrl,
    androidApp,
    provisioning,
    links,
  } = services
  const hasAndroidApp = () => hasFile(androidApp)
  const importer = new InventoryImport(store, inventory, audit)
  const equipment = new EquipmentImport(store, inventory, audit)
  const parts = new Parts(store, audit)
  const installer = new GuardInstaller({
    fleet,
    guards,
    packages: guardPackages,
    rootKeys: guardRootKeys,
    jobs,
    audit,
    panelUrl,
    origin: passkeys.config.origin,
    rpId: passkeys.config.rpId,
    links,
    installs: guardInstalls,
  })
  const router = new Router({ find: (req, operator) => passkeys.session(operator.email, sessionTokenFrom(req)), required: passkeys.config.required })

  const signedAction = async (operator: string, device: PanelDevice, grant: SignedGrant | undefined, scope: GrantScope, detail?: string): Promise<SignedGrant | null> => {
    if (!grant) {
      if (passkeys.config.required || guards.has(device.id)) throw new HttpError(403, 'confirm this action with your passkey')
      return null
    }
    const verified = await passkeys.verifyGrant(operator, grant, { scope, node: device.id, detail })
    await audit.record({ operator, pc: device.name, deviceId: device.id, action: 'passkey signature', detail: `${verified.scope}: ${verified.detail}` })
    return grant
  }

  const signedIdentity = async (operator: string, grant: SignedGrant | undefined, detail: string): Promise<void> => {
    if (!grant) {
      if (passkeys.config.required) throw new HttpError(403, 'confirm this change with your passkey')
      return
    }
    const verified = await passkeys.verifyGrant(operator, grant, { scope: 'device', node: null, detail })
    await audit.record({ operator, pc: '', action: 'passkey signature', detail: `${verified.scope}: ${verified.detail}` })
  }

  const access = async (
    operator: string,
    device: PanelDevice,
    raw: unknown,
    kind: GuardKind,
    detail?: string,
  ): Promise<{ grant: SignedGrant | null } | { waiting: GuardRequestView }> => {
    if (kind === 'screen' && device.guardOutside) throw new HttpError(409, GUARD_OUTSIDE)
    const input = parse(actionGrantInput, raw ?? {})
    const scope = GRANT_SCOPE[kind]
    const open = () => guards.openFor(device.id, operator) && device.online
    if (input.guardRequest) {
      const grant = guards.approvedGrant(input.guardRequest, operator, device.id, kind, detail)
      passkeys.requireActive(operator, grant.credentialId)
      if (!open()) throw new HttpError(409, 'the computer has not opened access yet')
      return { grant }
    }
    const grant = await signedAction(operator, device, input.grant, scope, detail)
    if (!guards.has(device.id) || open()) return { grant }
    if (!input.reason) throw new HttpError(400, 'tell the person why you need access')
    const waiting = await guards.request(
      { node: device.id, kind, asker: { type: 'operator', name: displayNameFor(store, operator), grant: grant! }, reason: input.reason, holder: operator },
      audit,
      operator,
    )
    return { waiting }
  }

  router.on('GET', '/api/me', ({ operator, req }) => ({ ...me(store, operator.email, operator.admin), passkey: passkeys.state(operator.email, sessionTokenFrom(req)) }), 'open')

  router.on('POST', '/api/passkeys/register/options', ({ operator }) => passkeys.registrationOptions(operator.email), 'open')

  router.on(
    'POST',
    '/api/passkeys/register',
    async ({ operator, body }) => {
      const { label, response } = parse(registerInput, await body())
      return passkeys.register(operator.email, response as unknown as RegistrationResponseJSON, label)
    },
    'open',
  )

  router.on('POST', '/api/passkeys/login/options', ({ operator }) => passkeys.loginOptions(operator.email), 'open')

  router.on(
    'POST',
    '/api/passkeys/login',
    async ({ operator, body, res }) => {
      const { response } = parse(loginInput, await body())
      res.setHeader('set-cookie', sessionCookie(await passkeys.login(operator.email, response as unknown as AuthenticationResponseJSON)))
      return { signedIn: true }
    },
    'open',
  )

  router.on(
    'POST',
    '/api/passkeys/logout',
    ({ req, res }) => {
      passkeys.logout(sessionTokenFrom(req))
      res.setHeader('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`)
    },
    'open',
  )

  router.on('GET', '/api/passkeys', ({ operator }) => ({
    keys: passkeys.list(operator.email, operator.admin).map((key) => ({
      ...key,
      operatorName: displayNameFor(store, key.operator),
      approvedByName: key.approvedBy ? displayNameFor(store, key.approvedBy) : null,
    })),
    roots: operator.admin ? passkeys.rootKeys() : [],
  }))

  router.on('POST', '/api/grants/options', async ({ operator, session, body }) => {
    if (!session) throw new HttpError(401, 'passkey required')
    const request = parse(grantRequestInput, await body())
    if (request.scope === 'key') return passkeys.grantOptions(operator.email, session.credentialId, request)
    if (request.scope === 'enroll') return passkeys.grantOptions(operator.email, session.credentialId, { scope: 'enroll', detail: provisioningDetail(request.group) })
    if (request.scope === 'identity') {
      if (!findPerson(store, request.personId)) throw new HttpError(404, 'person not found')
      return passkeys.grantOptions(operator.email, session.credentialId, {
        scope: 'device',
        node: null,
        detail: identityDetail(request.personId, request.email ?? null, request.slackId ?? null),
      })
    }
    const device = await fleet.get(nodeIdFrom(request.deviceId))
    return passkeys.grantOptions(operator.email, session.credentialId, {
      scope: request.scope,
      node: device.id,
      detail: request.scope === 'screen' ? 'screen' : request.detail,
    })
  })

  router.on('POST', '/api/passkeys/:id/approve', async ({ operator, params, body }) => {
    const { grant } = parse(keyDecisionInput, await body())
    return passkeys.approve(operator.email, params.id, grant)
  })

  router.on('POST', '/api/passkeys/:id/revoke', async ({ operator, params, body }) => {
    const { grant } = parse(keyDecisionInput, await body())
    await passkeys.revoke(operator.email, params.id, grant)
  })

  router.on('GET', '/api/summary', async () => {
    const devices = await fleet.list().catch(() => null)
    if (devices) await inventory.sync(devices)
    return {
      devices: devices?.length ?? null,
      inventory: inventory.count(),
      people: listPeople(store).filter((person) => person.status !== 'left').length,
    }
  })

  router.on('GET', '/api/overview', () => overview(store, fleet, approvals))

  router.on('GET', '/api/settings/device-rules', () => readDeviceRules(store))

  router.on('PUT', '/api/settings/device-rules', async ({ body, operator }) => {
    const rules = saveDeviceRules(store, parse(deviceRulesInput, await body()), operator.email)
    await audit.record({ operator: operator.email, pc: '', action: 'device rules changed', detail: `disk ${rules.diskWarn}/${rules.diskBad} · battery ${rules.batteryWarn}/${rules.batteryBad}` })
    return rules
  })

  router.on('GET', '/api/settings/operators', () => operatorRoster(store, { slackOperators: [...OPERATORS] }))

  router.on('GET', '/api/devices', async () => {
    await enrollments.claimWaiting()
    return fleet.list()
  })

  const installOnConfirm = async (operator: string, device: PanelDevice, raw: unknown): Promise<{ plan: InstallPlan; grant: SignedGrant | null } | null> => {
    if (!installer.requiredOnConfirm(device)) return null
    if (!device.online) throw new HttpError(409, 'the computer must be online so the access guard can install')
    const { grant } = parse(actionGrantInput, raw ?? {})
    const plan = await installer.plan(device)
    return { plan, grant: await signedAction(operator, device, grant, 'device', GUARD_INSTALL_DETAIL) }
  }

  const guardFor = (node: string, operator: string) => {
    const summary = guards.summary(node)
    return summary ? { ...summary, yoursUntil: guards.openUntilFor(node, operator) } : null
  }

  router.on('GET', '/api/devices/:id', async ({ params, operator }) => {
    const device = await fleet.get(nodeIdFrom(params.id))
    return {
      device,
      readings: fleet.readings(device.id),
      history: namedAudit(store, { deviceId: device.id, deviceName: device.meshName, limit: 6 }),
      job: jobs.running(device.id) ?? null,
      item: inventory.itemForDevice(device.id),
      guard: guardFor(device.id, operator.email),
      arrival: device.recognized ? null : enrollments.arrivalOf(device.id),
    }
  })

  router.on('PUT', '/api/devices/:id/person', async ({ params, body, operator }) => {
    const raw = await body()
    const { personId: chosen } = parse(assignInput, raw)
    const device = await fleet.get(nodeIdFrom(params.id))
    await signedAction(operator.email, device, parse(identityGrantInput, raw).grant, 'device', ownerDetail(chosen))
    const item = inventory.itemForDevice(device.id)
    if (item) {
      await inventory.handOver(item.id, { personId: chosen, kind: 'delivery' }, operator.email)
      return fleet.get(device.id)
    }
    fleet.assign(device.id, chosen)
    const person = chosen ? findPerson(store, chosen) : undefined
    await audit.record({
      operator: operator.email,
      pc: device.name,
      deviceId: device.id,
      action: 'device assigned',
      detail: person ? person.name : 'to stock',
    })
    fleet.invalidate()
    return fleet.get(device.id)
  })

  router.on('POST', '/api/devices/:id/confirm', async ({ params, body, operator }) => {
    const raw = await body()
    const { personId: chosen, name } = parse(confirmInput, raw)
    const device = await fleet.get(nodeIdFrom(params.id))
    if (device.recognized) throw new HttpError(409, 'this device is already recognized')
    const install = await installOnConfirm(operator.email, device, raw)
    fleet.confirm(device.id, chosen, name || null, operator.email)
    const person = chosen ? findPerson(store, chosen) : undefined
    await audit.record({
      operator: operator.email,
      pc: name || device.meshName,
      deviceId: device.id,
      action: 'device confirmed',
      detail: person ? person.name : 'to stock',
    })
    fleet.invalidate()
    const confirmed = await fleet.get(device.id)
    return { ...confirmed, guardInstall: install ? installer.start(confirmed, operator.email, install.grant, install.plan) : null }
  })

  router.on('PUT', '/api/devices/:id/name', async ({ params, body, operator }) => {
    const { name } = parse(renameInput, await body())
    const device = await fleet.get(nodeIdFrom(params.id))
    fleet.rename(device.id, name || null)
    await audit.record({ operator: operator.email, pc: name || device.meshName, deviceId: device.id, action: 'device renamed', detail: device.name })
    return fleet.get(device.id)
  })

  router.on('POST', '/api/devices/:id/diagnose', async ({ params, operator, body }) => {
    const device = await fleet.get(nodeIdFrom(params.id))
    const allowed = await access(operator.email, device, await body(), 'device')
    if ('waiting' in allowed) return allowed
    return actions.diagnose(device.id, operator.email, allowed.grant)
  })

  router.on('POST', '/api/devices/:id/notice', async ({ params, body, operator }) => {
    const raw = await body()
    const { title, message } = parse(noticeInput, raw)
    const device = await fleet.get(nodeIdFrom(params.id))
    const allowed = await access(operator.email, device, raw, 'device')
    if ('waiting' in allowed) return allowed
    await actions.notice(device.id, operator.email, title, message, allowed.grant)
  })

  router.on('POST', '/api/devices/:id/apps', async ({ params, body, operator }) => {
    const raw = await body()
    const { filter } = parse(appsInput, raw)
    const device = await fleet.get(nodeIdFrom(params.id))
    const allowed = await access(operator.email, device, raw, 'device')
    if ('waiting' in allowed) return allowed
    return actions.apps(device.id, operator.email, filter, allowed.grant)
  })

  router.on('POST', '/api/devices/:id/actions', async ({ params, body, operator }) => {
    const raw = await body()
    const { action, app } = parse(phoneActionInput, raw)
    const device = await fleet.get(nodeIdFrom(params.id))
    const allowed = await access(operator.email, device, raw, 'device')
    if ('waiting' in allowed) return allowed
    return actions.phoneAction(device.id, operator.email, action, app, allowed.grant)
  })

  router.on('POST', '/api/devices/:id/ask', async ({ params, body, operator }) => {
    const raw = await body()
    const { problem } = parse(askInput, raw)
    const device = await fleet.get(nodeIdFrom(params.id))
    const allowed = await access(operator.email, device, raw, 'ai')
    if ('waiting' in allowed) return allowed
    return actions.ask(device.id, operator.email, problem, allowed.grant)
  })

  router.on('POST', '/api/devices/:id/screen-ticket', async ({ params, body, operator }) => {
    const device = await fleet.get(nodeIdFrom(params.id))
    const allowed = await access(operator.email, device, await body(), 'screen')
    if ('waiting' in allowed) return allowed
    return { ticket: screenTickets.issue(operator.email, device.id, allowed.grant) }
  })

  router.on('GET', '/api/devices/:id/guard', async ({ params, operator }) => {
    const device = await fleet.get(nodeIdFrom(params.id))
    return {
      guard: guardFor(device.id, operator.email),
      online: device.online,
      name: device.name,
      person: device.person?.name ?? null,
      installOnConfirm: (await installer.onConfirm(device)) !== null,
      guardRequired: installer.requiredOnConfirm(device),
      system: guardSystemOf(device.kind),
    }
  })

  router.on('GET', '/api/devices/:id/guard/requests/:request', async ({ params, operator }) => {
    const device = await fleet.get(nodeIdFrom(params.id))
    const request = await guards.viewFresh(params.request)
    if (!request || request.node !== device.id || !guards.askedBy(request.id, operator.email)) throw new HttpError(404, 'access request not found')
    return { request, ready: request.status === 'approved' && guards.openFor(device.id, operator.email) && device.online }
  })

  router.on('POST', '/api/devices/:id/guard/end', async ({ params, operator }) => {
    await guards.end(nodeIdFrom(params.id), operator.email, audit)
  })

  router.on('POST', '/api/devices/:id/guard/forget', async ({ params, body, operator }) => {
    const device = await fleet.get(nodeIdFrom(params.id))
    if (!guards.has(device.id)) throw new HttpError(404, 'this device has no access guard')
    const { grant } = parse(actionGrantInput, (await body()) ?? {})
    const signed = await signedAction(operator.email, device, grant, 'device', GUARD_FORGET_DETAIL)
    await guards.forget(device.id, operator.email, audit)
    await moveGuardGroup(fleet, audit, device, operator.email, signed, 'out')
  })

  router.on('POST', '/api/devices/:id/guard/install', async ({ params, body, operator }) => {
    const device = await fleet.get(nodeIdFrom(params.id))
    const plan = await installer.plan(device)
    if (!device.recognized) throw new HttpError(409, 'confirm who this device belongs to before acting on it')
    const allowed = await access(operator.email, device, await body(), 'device', GUARD_INSTALL_DETAIL)
    if ('waiting' in allowed) return allowed
    if (!device.online) throw new HttpError(409, 'the device is not connected right now')
    return installer.start(device, operator.email, allowed.grant, plan)
  })

  router.on('GET', '/api/jobs/:id', ({ params }) => jobs.get(params.id))

  router.on('GET', '/api/inventory', async () => {
    const list = await inventory.list()
    const pending = terms.pendingItems()
    return { ...list, items: list.items.map((item) => ({ ...item, termPending: pending.has(item.id) })) }
  })

  router.on('GET', '/api/settings/terms', () => ({ ...terms.settings(), reachable: botReaches(store) }))

  router.on('PUT', '/api/settings/terms', async ({ body, operator }) => {
    const settings = terms.save(parse(termSettingsInput, await body()), operator.email)
    await audit.record({ operator: operator.email, pc: 'painel', action: 'term settings changed', detail: `${settings.enabled ? 'on' : 'off'} · version ${settings.version}` })
    return settings
  })

  router.on('GET', '/api/inventory/terms/:id/pdf', ({ params, res }) => {
    const id = Number(params.id)
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(404, 'term not found')
    const { name, data } = terms.pdf(id)
    res.writeHead(200, {
      'content-type': 'application/pdf',
      'content-length': String(data.length),
      'content-disposition': `attachment; filename="${name}"`,
      'cache-control': 'private, no-store',
    })
    res.end(data)
  })

  router.on('POST', '/api/inventory/import/columns', async ({ body }) => ({ columns: importer.columns(parse(columnsInput, await body()).headers) }))

  router.on('POST', '/api/inventory/import/preview', async ({ body }) => importer.review(parse(importInput, await body(IMPORT_BODY_BYTES))))

  router.on('POST', '/api/inventory/import', async ({ body, operator }) => importer.commit(parse(importInput, await body(IMPORT_BODY_BYTES)), operator.email))

  router.on('POST', '/api/inventory/import/equipment/preview', async ({ body }) => equipment.review(parse(equipmentInput, await body(IMPORT_BODY_BYTES))))

  router.on('POST', '/api/inventory/import/equipment', async ({ body, operator }) => equipment.commit(parse(equipmentInput, await body(IMPORT_BODY_BYTES)), operator.email))

  router.on('GET', '/api/inventory/holdings', () => inventory.holdingsLog())

  router.on('GET', '/api/inventory/imports/:id', ({ params }) => importer.detail(importId(params.id)))

  router.on('POST', '/api/inventory/imports/:id/undo', async ({ params, operator }) => {
    await importer.undo(importId(params.id), operator.email)
  })

  router.on('GET', '/api/inventory/lookup', ({ query }) => ({ item: inventory.lookupSerial(query.get('serial') ?? '') }))

  router.on('POST', '/api/inventory', async ({ body, operator }) => ({ id: await inventory.create(parse(createItemInput, await body()), operator.email) }))

  router.on('GET', '/api/inventory/:id', async ({ params }) => {
    const id = itemId(params.id)
    const detail = await inventory.get(id)
    return { ...detail, terms: terms.forItem(id), parts: parts.list(id) }
  })


  router.on('POST', '/api/inventory/:id/parts', async ({ params, body, operator }) => parts.add(itemId(params.id), parse(partInput, await body()), operator.email))

  router.on('DELETE', '/api/inventory/:id/parts/:part', async ({ params, operator }) => {
    await parts.remove(itemId(params.id), itemId(params.part), operator.email)
  })

  router.on('PUT', '/api/inventory/:id', async ({ params, body, operator }) => {
    await inventory.edit(itemId(params.id), parse(itemInput, await body()), operator.email)
  })

  router.on('POST', '/api/inventory/:id/hand-over', async ({ params, body, operator }) => {
    await inventory.handOver(itemId(params.id), parse(handOverInput, await body()), operator.email)
  })

  router.on('PUT', '/api/inventory/:id/state', async ({ params, body, operator }) => {
    await inventory.setState(itemId(params.id), parse(stateInput, await body()), operator.email)
  })

  router.on('PUT', '/api/inventory/:id/complaints', async ({ params, body, operator }) => {
    await inventory.setComplaints(itemId(params.id), parse(complaintsInput, await body()).complaints, operator.email)
  })

  router.on('DELETE', '/api/inventory/:id/review', async ({ params, operator }) => {
    await inventory.clearReview(itemId(params.id), operator.email)
  })

  router.on('POST', '/api/approvals/:id', async ({ params, body, operator }) => {
    const { approve } = parse(decisionInput, await body())
    approvals.decide(params.id, approve, operator.email)
  })

  router.on('GET', '/api/people', async ({ query }) => {
    settleDepartures(store, localDay(new Date()))
    const devices = await fleet.list().catch(() => [])
    const { items } = await inventory.list()
    const held = items.filter((item) => item.person && item.state !== 'disposed')
    return (query.get('all') === '1' ? listAllPeople(store) : listPeople(store)).map((person) => {
      const own = held.filter((item) => item.person!.id === person.id)
      const notebook = own.filter((item) => item.kind === 'computer').sort((a, b) => (b.replacement?.score ?? -1) - (a.replacement?.score ?? -1))[0]
      return {
        ...person,
        devices: devices
          .filter((device) => device.person?.id === person.id)
          .map((device) => ({ id: device.id, name: device.name, kind: device.kind, online: device.online, state: device.state })),
        notebook: notebook
          ? { id: notebook.id, title: notebook.model ?? notebook.device?.name ?? notebook.tag ?? `#${notebook.id}`, specs: notebook.specs, app: Boolean(notebook.device), replacement: notebook.replacement }
          : null,
        peripherals: own.filter((item) => item.kind === 'peripheral' || item.kind === 'monitor').map((item) => item.model ?? item.tag ?? `#${item.id}`),
        holding: own.length,
      }
    })
  })

  router.on('POST', '/api/people', async ({ body, operator }) => {
    const person = createPerson(store, parse(personInput, await body()), operator.email)
    await audit.record({ operator: operator.email, pc: '', action: 'person added', detail: person.name })
    return person
  })

  router.on('PUT', '/api/people/:id', async ({ params, body, operator }) => {
    const id = personId(params.id)
    const raw = await body()
    const input = parse(personInput, raw)
    const before = findPerson(store, id)
    if (before && ((before.email ?? null) !== (input.email ?? null) || (before.slackId ?? null) !== (input.slackId ?? null))) {
      await signedIdentity(operator.email, parse(identityGrantInput, raw).grant, identityDetail(id, input.email ?? null, input.slackId ?? null))
    }
    const after = updatePerson(store, id, input)
    const changes = before ? personChanges(before, after) : []
    if (changes.length) await audit.record({ operator: operator.email, pc: '', action: 'person edited', detail: `${after.name} · ${changes.join(' · ')}` })
    return after
  })

  router.on('GET', '/api/people/:id/timeline', ({ params }) => {
    settleDepartures(store, localDay(new Date()))
    return personTimeline(store, inventory, terms, parts, personId(params.id))
  })

  router.on('POST', '/api/people/:id/offboard', async ({ params, body, operator }) => {
    const id = personId(params.id)
    const input = parse(offboardInput, await body())
    offboardable(store, id)
    let collected = 0
    if (input.collect) {
      const { items } = await inventory.list()
      for (const item of items) {
        if (item.person?.id !== id || (item.state !== 'in_use' && item.state !== 'on_loan')) continue
        await inventory.setState(item.id, { state: 'to_collect', note: null }, operator.email)
        collected += 1
      }
    }
    const person = offboardPerson(store, id, input.lastDay, localDay(new Date()))
    await audit.record({ operator: operator.email, pc: '', action: 'person offboarded', detail: `${person.name} · ${input.lastDay} · ${collected}` })
    return { person, collected }
  })

  router.on('POST', '/api/people/:id/reinstate', async ({ params, operator }) => {
    const person = reinstatePerson(store, personId(params.id))
    await audit.record({ operator: operator.email, pc: '', action: 'person reinstated', detail: person.name })
    return person
  })

  router.on('POST', '/api/enrollments', async ({ body, operator }) => {
    const raw = await body()
    const input = parse(enrollmentInput, raw)
    if (!input.managed) return enrollments.start(input, operator.email, operator.admin)
    if (input.kind !== 'phone') throw new HttpError(400, 'only phones have a managed mode')
    if (input.test && !operator.admin) throw new HttpError(403, 'only an admin can send a device to the test group')
    if (!provisioning.enabled) throw new HttpError(409, 'the managed mode is not configured on this panel')
    if (!(await hasAndroidApp())) throw new HttpError(409, 'there is no Android app on this server for the phone to install')
    const { grant } = parse(managedEnrollmentInput, raw)
    const detail = provisioningDetail(input.test ? 'test' : 'phone')
    if (grant) {
      const verified = await passkeys.verifyOnce(operator.email, grant, { scope: 'enroll', node: null, detail })
      await audit.record({ operator: operator.email, pc: input.displayName ?? '', action: 'passkey signature', detail: `${verified.scope}: ${verified.detail}` })
    } else if (passkeys.config.required) {
      throw new HttpError(403, 'confirm this action with your passkey')
    }
    const { code, ...enrollment } = await enrollments.start(input, operator.email, operator.admin)
    if (!code) throw new HttpError(500, 'the managed enrollment has no code')
    return { ...enrollment, provisioning: provisioning.managedPayload(code) }
  })

  router.on('GET', '/api/enrollments/:id', ({ params }) => enrollments.get(params.id))

  router.on('POST', '/api/enrollments/:id/confirm', async ({ params, body, operator }) => {
    const arrived = await enrollments.get(params.id)
    const install = arrived.status === 'arrived' && arrived.device ? await installOnConfirm(operator.email, arrived.device, await body()) : null
    const enrollment = await enrollments.confirm(params.id, operator.email)
    const device = enrollment.device
    return { ...enrollment, guardInstall: install && device ? installer.start(device, operator.email, install.grant, install.plan) : null }
  })

  router.on('POST', '/api/enrollments/:id/refuse', ({ params, operator }) => enrollments.refuse(params.id, operator.email))

  router.on('GET', '/api/enrollments/:id/installer', async ({ params, query, res }) => {
    const { body, filename } = await enrollments.installer(params.id, archInput.parse(query.get('arch')), meshUrl)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    })
    body.pipe(res)
  })

  router.on('GET', '/api/downloads', async () => {
    const present = await hasAndroidApp()
    return { androidApp: present, appLink: present ? androidAppLink(panelUrl, links) : null, managedPhones: present && provisioning.enabled }
  })

  router.on('GET', '/api/downloads/android-app', ({ res }) => sendAndroidApp(androidApp, res))

  router.on('GET', '/api/audit', ({ query }) =>
    namedAudit(store, {
      deviceId: query.get('device') ?? undefined,
      before: Number(query.get('before')) || undefined,
      limit: Number(query.get('limit')) || 50,
    }),
  )

  return router
}
