import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inProduction } from '../api/http.ts'
import { passkeyConfig } from '../api/passkeys.ts'
import { aiRunsCommands } from '../autonomy.ts'
import { startPanel } from '../server.ts'
import { openStore } from '../store.ts'
import { tagPrefix } from '../tags.ts'
import { timeZone } from '../zone.ts'
import { demoAnswer } from './answer.ts'
import { Calendar, DEMO_WORKDAYS } from './calendar.ts'
import { ADMIN, emailOf, person } from './company.ts'
import { DEMO_GROUPS, DEMO_GUARDED_GROUPS, DEMO_MESH_URL, DemoMesh, demoNodes } from './mesh.ts'
import { seed } from './seed.ts'

const LIVE_LATENCY_MS = 700

if (inProduction()) {
  console.error('The demo fills the panel with a fictional company and a fixed operator; it refuses to run with NODE_ENV=production.')
  process.exit(1)
}

process.env.SUPPORT_TIMEZONE ??= 'America/New_York'
process.env.SUPPORT_LOCALE ??= 'en'
process.env.PANEL_LOCALE ??= process.env.SUPPORT_LOCALE
process.env.SUPPORT_COMPANY_NAME ??= 'Northwind'
process.env.SUPPORT_COMPANY_LEGAL_NAME ??= 'Northwind Traders Inc.'
process.env.PANEL_DEV_OPERATOR = emailOf(ADMIN)
process.env.PANEL_ADMINS = emailOf(ADMIN)
delete process.env.PANEL_PROXY_SIGNATURE_KEY
delete process.env.SLACK_BOT_TOKEN

const here = dirname(fileURLToPath(import.meta.url))
const panelDir = resolve(here, '..', '..', '..', 'panel')
const panelDist = join(panelDir, 'dist')
if (!existsSync(join(panelDist, 'index.html'))) {
  console.log('The panel is not built yet; building it once…')
  const built = spawnSync('pnpm', ['build'], { cwd: panelDir, stdio: 'inherit' })
  if (built.status !== 0) {
    console.error('Could not build the panel. Run `cd panel && pnpm install && pnpm build`, then `pnpm demo` again.')
    process.exit(1)
  }
}

const file = resolve(process.env.DEMO_DB ?? join('.scratch', 'demo.db'))
const keep = process.env.DEMO_KEEP === '1' && existsSync(file)
if (!keep) for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true })

const port = Number(process.env.PORT ?? 8080)
const panelUrl = `http://localhost:${port}`
const store = openStore(file)
const calendar = new Calendar(Date.now(), DEMO_WORKDAYS, timeZone())
const mesh = new DemoMesh(panelUrl, demoNodes(calendar))

if (!keep) {
  const started = Date.now()
  await seed(store, mesh, calendar)
  console.log(`Seeded Northwind in ${Date.now() - started} ms (${file})`)
}
mesh.latencyMs = LIVE_LATENCY_MS

startPanel({
  store,
  mesh,
  screenMesh: null,
  meshUrl: DEMO_MESH_URL,
  meshPublicUrl: DEMO_MESH_URL,
  panelUrl,
  guardedGroups: DEMO_GUARDED_GROUPS,
  guardPackages: join(dirname(file), 'downloads', 'guard'),
  linkKeyFile: join(dirname(file), 'download-links.key'),
  passkeys: passkeyConfig({ PANEL_ORIGIN: panelUrl, PANEL_PASSKEY_REQUIRED: 'false' }),
  groups: DEMO_GROUPS,
  androidApp: join(dirname(file), 'downloads', 'it-support-demo.apk'),
  panelDist,
  settings: {
    locale: process.env.PANEL_LOCALE,
    company: process.env.SUPPORT_COMPANY_NAME,
    currency: process.env.PANEL_CURRENCY,
    timezone: timeZone(),
    ai: aiRunsCommands() ? 'autonomous' : 'approval',
    'tag-prefix': tagPrefix(),
  },
  aiRunsCommands: aiRunsCommands(),
  port,
  host: process.env.HOST ?? '127.0.0.1',
  answer: demoAnswer(mesh),
})

console.log(`Demo ready at ${panelUrl}, signed in as ${person(ADMIN).name} (${emailOf(ADMIN)}). No MeshCentral, Slack or AI key is used.`)
