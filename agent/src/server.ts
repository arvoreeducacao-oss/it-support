import { type Server, type ServerResponse, createServer } from 'node:http'
import type { respond } from './agent.ts'
import { DeviceActions } from './api/actions.ts'
import { Approvals } from './api/approvals.ts'
import { ANDROID_ENROLL_PATH, AndroidProvisioning, PhoneCodes } from './api/android-provisioning.ts'
import { ANDROID_APP_PURPOSE, PUBLIC_APP_PATH, androidAppLink, notFound, sendAndroidApp } from './api/downloads.ts'
import { type EnrollmentGroups, Enrollments } from './api/enrollments.ts'
import { Fleet } from './api/fleet.ts'
import { GuardApi, GuardPackages, GuardWatch, Guards, guardPath, readGuardRootKeys } from './api/guard.ts'
import { HttpError, panelAdmins } from './api/http.ts'
import { Inventory } from './api/inventory.ts'
import { Jobs } from './api/jobs.ts'
import { DownloadLinks, linkKeyFrom } from './api/links.ts'
import { type PasskeyConfig, Passkeys } from './api/passkeys.ts'
import { buildApi } from './api/routes.ts'
import { SCREEN_PATH, ScreenSessions, ScreenTickets } from './api/screen.ts'
import { type PanelSettings, SECURITY_HEADERS, StaticSite } from './api/static.ts'
import { Audit } from './audit.ts'
import type { Mesh } from './mesh.ts'
import type { Store } from './store.ts'
import { Terms } from './terms.ts'

const GUARD_WATCH_MS = 30_000
const INSTALL_PATH = /^\/install\/([0-9a-f-]{36})\/([a-z0-9-]{1,16})$/

export type GuardedGroups = { mac: string; windows: string; linux: string }

export type PanelOptions = {
  store: Store
  mesh: Mesh
  screenMesh: Mesh | null
  meshUrl: string
  meshPublicUrl: string
  panelUrl: string
  groups: EnrollmentGroups
  guardedGroups: GuardedGroups
  androidApp: string
  androidSigningCertSha256?: string | null
  linkKeyFile: string
  guardPackages: string
  guardRootKeysFile?: string
  passkeys: PasskeyConfig
  panelDist: string
  settings: PanelSettings
  port: number
  host: string
  answer?: typeof respond
  aiRunsCommands: boolean
}

export type Panel = {
  server: Server
  store: Store
  fleet: Fleet
  approvals: Approvals
  terms: Terms
  inventory: Inventory
  enrollments: Enrollments
  guards: Guards
  guardWatch: GuardWatch
  links: DownloadLinks
}

export function startPanel(options: PanelOptions): Panel {
  const { store, mesh, screenMesh, groups, androidApp } = options
  const audit = new Audit(store, 'panel')
  const fleet = new Fleet(mesh, store, groups.test, groups.mac, groups.linux, new Set(Object.values(options.guardedGroups)))
  const jobs = new Jobs()
  const approvals = new Approvals(store)
  const links = new DownloadLinks(linkKeyFrom(options.linkKeyFile))
  const enrollments = new Enrollments(fleet, audit, groups, options.meshPublicUrl, { panelUrl: options.panelUrl, links }, new PhoneCodes(store, options.panelUrl))
  const actions = new DeviceActions(fleet, jobs, audit, options.answer, options.aiRunsCommands ? null : approvals)
  const inventory = new Inventory(store, fleet, audit)
  const terms = new Terms(store, audit)
  inventory.onHandOver((event) => terms.handOver(event))
  const passkeys = new Passkeys(store, audit, options.passkeys, () => panelAdmins(), mesh)
  const screenTickets = new ScreenTickets()
  const provisioning = new AndroidProvisioning(store, audit, {
    panelUrl: options.panelUrl,
    appLink: () => androidAppLink(options.panelUrl, links),
    signingCertSha256: options.androidSigningCertSha256 || null,
  })
  if (!provisioning.enabled) console.log('ANDROID_SIGNING_CERT_SHA256 not set; managed phones are off')
  const guardAudit = new Audit(store, 'guard')
  const guards = new Guards(store, guardAudit, (node) => fleet.get(node).then((device) => device.name).catch(() => node))
  const guardPackages = new GuardPackages(options.guardPackages)
  const guardWatch = new GuardWatch({ fleet, guards, audit: guardAudit, guardedGroups: options.guardedGroups })
  const watching = setInterval(
    () => void guardWatch.check().catch((error: unknown) => console.error('guard watch failed', error instanceof Error ? error.message : error)),
    GUARD_WATCH_MS,
  )
  watching.unref()
  const guardApi = new GuardApi(guards, { keys: () => passkeys.approvedKeys(), revoked: () => passkeys.revocations() }, guardPackages, links)
  const api = buildApi({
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
    guardRootKeys: () => readGuardRootKeys(options.guardRootKeysFile),
    meshUrl: options.meshUrl,
    panelUrl: options.panelUrl,
    androidApp,
    provisioning,
    links,
  })
  const screens = new ScreenSessions(fleet, screenMesh, audit, passkeys, screenTickets)
  const site = new StaticSite(options.panelDist, options.settings)

  async function sendInstaller(id: string, target: string, token: string | null, res: ServerResponse, headOnly: boolean): Promise<void> {
    try {
      const { body, filename } = await enrollments.publicInstaller(id, target, token, options.meshUrl)
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${filename}"`,
        'cache-control': 'no-store',
      })
      if (headOnly) {
        body.destroy()
        res.end()
        return
      }
      body.pipe(res)
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || error.status === 410)) {
        notFound(res)
        return
      }
      console.error('installer download failed', error instanceof Error ? error.message : error)
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }).end('installer unavailable')
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok')
      return
    }
    if (guardPath(req) !== null || url.pathname.startsWith('/guard/')) {
      await guardApi.handle(req, res, url)
      return
    }
    if (url.pathname === ANDROID_ENROLL_PATH) {
      await provisioning.handle(req, res)
      return
    }
    if (url.pathname === PUBLIC_APP_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!links.valid(ANDROID_APP_PURPOSE, url.searchParams.get('t'))) {
        notFound(res)
        return
      }
      await sendAndroidApp(androidApp, res, req.method === 'HEAD')
      return
    }
    const install = INSTALL_PATH.exec(url.pathname)
    if (install && (req.method === 'GET' || req.method === 'HEAD')) {
      await sendInstaller(install[1], install[2], url.searchParams.get('t'), res, req.method === 'HEAD')
      return
    }
    if (url.pathname.startsWith('/api/')) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
      await api.handle(req, res, url)
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' }).end('method not allowed')
      return
    }
    await site.serve(url.pathname, res).catch((error) => {
      console.error(error)
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end('panel unavailable')
    })
  })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://local')
    if (url.pathname !== SCREEN_PATH) {
      socket.destroy()
      return
    }
    void screens.upgrade(req, socket, head, url)
  })
  server.on('close', () => clearInterval(watching))

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void screens.closeAll().finally(() => process.exit(0))
    })
  }

  server.listen(options.port, options.host, () => console.log(`panel on ${options.host}:${options.port}`))

  return { server, store, fleet, approvals, terms, inventory, enrollments, guards, guardWatch, links }
}
