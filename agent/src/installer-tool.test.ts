import assert from 'node:assert/strict'
import { DownloadLinks } from './api/links.ts'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PhoneCodes } from './api/android-provisioning.ts'
import { Enrollments } from './api/enrollments.ts'
import { Fleet } from './api/fleet.ts'
import { createPerson } from './api/people.ts'
import { Audit, listAudit } from './audit.ts'
import type { OutgoingImage } from './requester.ts'
import { setLocale } from './i18n.ts'
import { androidQrImages, installerTools } from './installer-tool.ts'
import type { Device, Mesh } from './mesh.ts'
import { openStore } from './store.ts'

const APP = 'https://it.example.com/app/it-support.apk'

setLocale('pt-BR')
process.env.SUPPORT_AGENT_NAME = 'HelpAgent'
const TEST_LINKS = { panelUrl: 'https://ti.example.com', links: new DownloadLinks(Buffer.alloc(32, 7)) }

function fakeMesh(devices: Device[]) {
  return {
    listDevices: async () => devices,
    lastConnects: async () => ({}),
    systemInfo: async () => null,
    listGroups: async () => [
      { id: 'mesh//pc', name: 'Windows PCs' },
      { id: 'mesh//phones', name: 'Android phones' },
      { id: 'mesh//macs', name: 'Macs' },
      { id: 'mesh//linux', name: 'Linux' },
    ],
    inviteLink: async (group: string) => ({
      groupId: group === 'Windows PCs' ? 'mesh//pc' : group === 'Macs' ? 'mesh//macs' : group === 'Linux' ? 'mesh//linux' : 'mesh//phones',
      url: 'https://mesh.internal/agentinvite?c=abc',
    }),
    agentCertificateHash: async () => 'HASH',
  } as unknown as Mesh
}

type Upload = { text: string; images: OutgoingImage[] }

async function setup(upload?: (text: string, images: OutgoingImage[]) => Promise<void>) {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'installer-test-')), 'panel.db'))
  const fleet = new Fleet(fakeMesh([]), store)
  const audit = new Audit(store, 'panel')
  const enrollments = new Enrollments(fleet, audit, { pc: 'Windows PCs', phone: 'Android phones', mac: 'Macs', linux: 'Linux', test: 'Test devices' }, 'https://ti-agentes.example.com', TEST_LINKS, new PhoneCodes(fleet.store, 'https://ti.example.com'))
  const marina = createPerson(store, { name: 'Marina Souza', email: 'marina@example.com', area: 'Produto' }, 'op@example.com')
  const replies: string[] = []
  const tools = (personId: number | null) =>
    installerTools({
      start: (input, by) => enrollments.start(input, by),
      personId,
      by: 'marina@example.com',
      appUrl: APP,
      reply: async (text) => void replies.push(text),
      replyWithImages: upload,
    })
  const send = (personId: number | null, system: string) =>
    (tools(personId).send_installer.execute as (input: unknown, options: unknown) => Promise<string>)({ system }, { toolCallId: 'call', messages: [] })
  return { store, enrollments, marina, replies, tools, send }
}

test('the bot gives a Windows PC its one-hour invite link and the steps, for the person who asked', async () => {
  const ctx = await setup()
  const answer = await ctx.send(ctx.marina.id, 'windows')
  assert.match(answer, /Posted the installer/)
  assert.equal(ctx.replies.length, 1)
  assert.match(ctx.replies[0], /<https:\/\/ti\.example\.com\/install\/[0-9a-f-]{36}\/x64\?t=\d+\.[A-Za-z0-9_-]{43}\|Abrir o instalador>/)
  assert.match(ctx.replies[0], /administrador do Windows/)
  const row = ctx.store.prepare('SELECT kind, person_id, created_by, group_id FROM enrollments').get() as { kind: string; person_id: number; created_by: string; group_id: string }
  assert.deepEqual({ ...row }, { kind: 'pc', person_id: ctx.marina.id, created_by: 'marina@example.com', group_id: 'mesh//pc' })
  assert.ok(listAudit(ctx.store).some((event) => event.action === 'enrollment started: pc' && event.actor === 'marina@example.com' && event.detail === 'for Marina Souza'))
})

test('the bot gives a Mac the one-hour invite link to the installer, the Open Anyway step and the screen permissions, and no Terminal command', async () => {
  const ctx = await setup()
  await ctx.send(ctx.marina.id, 'mac')
  const [message] = ctx.replies
  assert.match(message, /<https:\/\/ti\.example\.com\/install\/[0-9a-f-]{36}\/mac\?t=\d+\.[A-Za-z0-9_-]{43}\|Abrir o instalador>/)
  assert.match(message, /\*Abrir Mesmo Assim\*/)
  assert.match(message, /O instalador, um arquivo que termina em \.pkg, baixa sozinho/)
  assert.match(message, /Abra o instalador com dois cliques\. O Mac avisa/)
  assert.doesNotMatch(message, /\.zip/)
  assert.match(message, /Feche o aviso com \*OK\*\. Não clique em \*Mover para o Lixo\*\./)
  assert.match(message, /Se o Mac avisar de novo, clique outra vez em \*Abrir Mesmo Assim\*/)
  assert.doesNotMatch(message, /Acesso Total ao Disco/)
  assert.match(message, /Na primeira vez que o suporte de TI pedir para ver a sua tela, o Mac pergunta duas vezes/)
  assert.match(message, /clique em \*Abrir Ajustes do Sistema\*, ligue o \*HelpAgent\* e digite a senha do Mac/)
  assert.match(message, /o suporte de TI só vê o fundo da tela, ligar a chave não resolve/)
  assert.match(message, /clique em \*-\* para remover e aceite o pedido do Mac na próxima sessão/)
  assert.match(message, /nos Macs antigos, \*meshagent\*/)
  assert.match(message, /ignorar o seletor de janelas privadas: clique em \*Permitir\*\. Esse pedido pode voltar uma vez por mês\./)
  assert.ok(message.indexOf('5. Em menos de um minuto') < message.indexOf('6. Na primeira vez'))
  assert.match(message, /só por um link que este bot mandou/)
  assert.doesNotMatch(message, /Terminal|sudo|curl/)
  assert.equal((ctx.store.prepare('SELECT kind FROM enrollments').get() as { kind: string }).kind, 'mac')
})

test('the bot gives a Linux computer the one-hour Terminal command, for the person who asked', async () => {
  const ctx = await setup()
  const answer = await ctx.send(ctx.marina.id, 'linux')
  assert.match(answer, /Posted the installer/)
  assert.equal(ctx.replies.length, 1)
  assert.match(ctx.replies[0], /computador Linux/)
  assert.match(ctx.replies[0], /sudo \.\/meshagent -install/)
  assert.match(ctx.replies[0], /&amp;&amp;/)
  assert.doesNotMatch(ctx.replies[0], /Abrir o instalador/)
  const row = ctx.store.prepare('SELECT kind, person_id FROM enrollments').get() as { kind: string; person_id: number }
  assert.deepEqual({ ...row }, { kind: 'linux', person_id: ctx.marina.id })
})

test('without image upload the bot gives an Android phone the app and the pairing link as text', async () => {
  const ctx = await setup()
  await ctx.send(ctx.marina.id, 'android')
  const [message] = ctx.replies
  assert.ok(message.includes(`<${APP}|Baixar o app>`))
  assert.match(message, /<mc:\/\/ti\.example\.com\/pair\/[A-Za-z0-9_-]{43}\|Cadastrar o celular>/)
  assert.match(message, /Código de cadastro: `mc:\/\/ti\.example\.com\/pair\/[A-Za-z0-9_-]{43}`/)
  assert.doesNotMatch(message, /HASH|phones/)
  assert.equal((ctx.store.prepare('SELECT kind FROM enrollments').get() as { kind: string }).kind, 'phone')
})

test('the bot posts the Android QR codes as images, the app one first, with the links kept as a fallback', async () => {
  const uploads: Upload[] = []
  const ctx = await setup(async (text, images) => void uploads.push({ text, images }))
  await ctx.send(ctx.marina.id, 'android')
  assert.equal(ctx.replies.length, 0)
  assert.equal(uploads.length, 1)
  const [{ text, images }] = uploads
  const pairing = (ctx.store.prepare('SELECT link FROM enrollments').get() as { link: string }).link
  assert.match(pairing, /^mc:\/\/ti\.example\.com\/pair\/[A-Za-z0-9_-]{43}$/)
  assert.match(text, /Leia o QR \*Baixar o app\* com a câmera/)
  assert.match(text, /leia o QR \*Cadastrar\*/)
  assert.ok(text.includes(`<${APP}|Baixar o app> e <${pairing}|Cadastrar o celular>`))
  assert.match(text, /O app pergunta \*Cadastrar este celular em …\?\*: toque em \*OK\*\. Ele conecta sozinho e mostra que está conectado\. Em seguida o suporte de TI confirma o cadastro\./)
  assert.doesNotMatch(text, /Connected|time de TI/)
  assert.match(text, /Play Protect pedir, toque em verificar o app e depois em \*Instalar\*/)
  assert.doesNotMatch(text, /toque em \*Conectar\*/)
  assert.deepEqual(
    images.map((image) => [image.filename, image.title]),
    [
      ['download-the-app.png', 'Baixar o app'],
      ['enroll.png', 'Cadastrar'],
    ],
  )
  const png = [0x89, 0x50, 0x4e, 0x47]
  assert.ok(images.every((image) => png.every((byte, index) => image.data[index] === byte)))
  const expected = await androidQrImages(APP, pairing)
  assert.deepEqual(
    images.map((image) => Buffer.from(image.data).toString('base64')),
    expected.map((image) => Buffer.from(image.data).toString('base64')),
  )
})

test('when the QR upload fails the bot still posts the Android links as text', async () => {
  const ctx = await setup(async () => {
    throw new Error('missing_scope')
  })
  await ctx.send(ctx.marina.id, 'android')
  assert.equal(ctx.replies.length, 1)
  assert.ok(ctx.replies[0].includes('|Cadastrar o celular>'))
})

test('a Mac or a Windows PC gets text even when image upload is available', async () => {
  const uploads: Upload[] = []
  const ctx = await setup(async (text, images) => void uploads.push({ text, images }))
  await ctx.send(ctx.marina.id, 'mac')
  await ctx.send(ctx.marina.id, 'windows')
  assert.equal(uploads.length, 0)
  assert.equal(ctx.replies.length, 2)
})

test('the bot sends one installer per device in an answer, and none to someone the panel does not know', async () => {
  const ctx = await setup()
  const tools = ctx.tools(ctx.marina.id)
  const send = tools.send_installer.execute as (input: unknown, options: unknown) => Promise<string>
  await send({ system: 'mac' }, { toolCallId: 'a', messages: [] })
  assert.match(await send({ system: 'mac' }, { toolCallId: 'b', messages: [] }), /already sent/)
  assert.equal(ctx.replies.length, 1)
  assert.match(await ctx.send(null, 'windows'), /not in the IT panel/)
  assert.equal(ctx.replies.length, 1)
  assert.equal((ctx.store.prepare('SELECT count(*) AS n FROM enrollments').get() as { n: number }).n, 1)
})

test('when the installer cannot be created the bot says so and hands the ticket to the team', async () => {
  const ctx = await setup()
  const tools = installerTools({
    start: async () => {
      throw new Error('the support server did not answer')
    },
    personId: ctx.marina.id,
    by: 'marina@example.com',
    appUrl: APP,
    reply: async (text) => void ctx.replies.push(text),
  })
  const answer = await (tools.send_installer.execute as (input: unknown, options: unknown) => Promise<string>)({ system: 'windows' }, { toolCallId: 'c', messages: [] })
  assert.match(answer, /could not be created/)
  assert.equal(ctx.replies.length, 0)
})

test('a device that arrives through a person enrollment comes to the operator with that person already chosen', async () => {
  const ctx = await setup()
  await ctx.send(ctx.marina.id, 'windows')
  const id = (ctx.store.prepare('SELECT id FROM enrollments').get() as { id: string }).id
  ctx.store.prepare('UPDATE enrollments SET node_id = ?, claimed_at = ? WHERE id = ?').run('node//new-pc', new Date().toISOString(), id)
  assert.deepEqual(ctx.enrollments.arrivalOf('node//new-pc'), { personId: ctx.marina.id, personName: 'Marina Souza', displayName: null })
  assert.equal(ctx.enrollments.arrivalOf('node//other'), null)
})

test('the installer is never posted outside a direct message', async () => {
  const { marina, enrollments, replies } = await setup()
  const tools = installerTools({
    start: (input, by) => enrollments.start(input, by),
    personId: marina.id,
    privateChat: false,
    by: 'marina@example.com',
    appUrl: APP,
    reply: async (text) => void replies.push(text),
  })
  const answer = await (tools.send_installer.execute as (input: unknown, options: unknown) => Promise<string>)({ system: 'mac' }, { toolCallId: 'c', messages: [] })
  assert.match(answer, /direct message/)
  assert.equal(replies.length, 0)
})
