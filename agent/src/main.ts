import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { androidAppLink } from './api/downloads.ts'
import { inProduction, proxySignatureKey } from './api/http.ts'
import { passkeyConfig } from './api/passkeys.ts'
import { Audit } from './audit.ts'
import { aiRunsCommands } from './autonomy.ts'
import { Mesh } from './mesh.ts'
import { startPanel } from './server.ts'
import { openStore } from './store.ts'
import { tagPrefix } from './tags.ts'
import { timeZone } from './zone.ts'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

if (inProduction() && process.env.PANEL_DEV_OPERATOR) throw new Error('PANEL_DEV_OPERATOR names a fixed operator for local runs; refusing to start in production with it set')
if (inProduction() && proxySignatureKey() === null) throw new Error('PANEL_PROXY_SIGNATURE_KEY is required in production: without it anyone who reaches the panel port can claim any operator')
if (inProduction() && !process.env.PANEL_URL) throw new Error('PANEL_URL is required in production: links in Slack, passkeys and the guard point at it')

const here = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT ?? 8080)
const MESH_URL = required('MESH_URL').replace(/\/+$/, '')
const MESH_PUBLIC_URL = (process.env.MESH_PUBLIC_URL ?? MESH_URL).replace(/\/+$/, '')
const PANEL_URL = (process.env.PANEL_URL ?? `http://localhost:${PORT}`).replace(/\/+$/, '')

const store = openStore()
const DATA_DIR = process.env.DATA_DIR ?? '.scratch'
const mesh = new Mesh(MESH_URL, required('MESH_USER'), required('MESH_PASS'))
const screenMesh =
  process.env.MESH_SCREEN_USER && process.env.MESH_SCREEN_PASS ? new Mesh(MESH_URL, process.env.MESH_SCREEN_USER, process.env.MESH_SCREEN_PASS) : null

const { fleet, approvals, terms, inventory, enrollments, guards, guardWatch, links } = startPanel({
  store,
  mesh,
  screenMesh,
  meshUrl: MESH_URL,
  meshPublicUrl: MESH_PUBLIC_URL,
  panelUrl: PANEL_URL,
  groups: {
    pc: process.env.MESH_PC_GROUP ?? 'Windows PCs',
    phone: process.env.MESH_PHONE_GROUP ?? 'Android phones',
    mac: process.env.MESH_MACS_GROUP ?? 'Macs',
    linux: process.env.MESH_LINUX_GROUP ?? 'Linux',
    test: process.env.MESH_TEST_GROUP ?? 'Test devices',
  },
  guardedGroups: {
    mac: process.env.MESH_GUARDED_MACS_GROUP ?? 'Guarded Macs',
    windows: process.env.MESH_GUARDED_PC_GROUP ?? 'Guarded Windows PCs',
    linux: process.env.MESH_GUARDED_LINUX_GROUP ?? 'Guarded Linux',
  },
  androidApp: process.env.PANEL_ANDROID_APP ?? join(DATA_DIR, 'downloads', 'it-support-test.apk'),
  androidSigningCertSha256: process.env.ANDROID_SIGNING_CERT_SHA256 || null,
  linkKeyFile: join(DATA_DIR, 'download-links.key'),
  guardPackages: process.env.GUARD_PACKAGES ?? join(DATA_DIR, 'downloads', 'guard'),
  guardRootKeysFile: process.env.GUARD_ROOT_KEYS_FILE,
  passkeys: passkeyConfig({ ...process.env, PANEL_ORIGIN: process.env.PANEL_ORIGIN ?? PANEL_URL }),
  panelDist: resolve(process.env.PANEL_DIST ?? join(here, '..', '..', 'panel', 'dist')),
  settings: {
    locale: process.env.PANEL_LOCALE,
    company: process.env.PANEL_COMPANY_NAME ?? process.env.SUPPORT_COMPANY_NAME,
    currency: process.env.PANEL_CURRENCY,
    timezone: timeZone(),
    ai: aiRunsCommands() ? 'autonomous' : 'approval',
    'tag-prefix': tagPrefix(),
  },
  aiRunsCommands: aiRunsCommands(),
  port: PORT,
  host: process.env.HOST ?? '0.0.0.0',
})

if (!screenMesh) console.log('MESH_SCREEN_USER not set; the screen viewer is off')

if (process.env.SLACK_BOT_TOKEN) {
  const { startSlack } = await import('./slack.ts')
  await startSlack({
    store,
    fleet,
    approvals,
    terms,
    inventory,
    audit: new Audit(store, 'slack'),
    guards,
    guardWatch,
    enrollments,
    panelUrl: PANEL_URL,
    androidAppLink: () => androidAppLink(PANEL_URL, links),
  })
} else console.log('SLACK_BOT_TOKEN not set; Slack bot off')
