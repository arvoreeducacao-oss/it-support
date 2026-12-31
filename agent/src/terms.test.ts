import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Fleet } from './api/fleet.ts'
import { Inventory } from './api/inventory.ts'
import { createPerson } from './api/people.ts'
import { Audit, listAudit } from './audit.ts'
import { setLocale } from './i18n.ts'
import type { Mesh } from './mesh.ts'
import { textPdf } from './pdf.ts'
import { openStore } from './store.ts'
import { loanReminder, returnReceipt, termAnswered, termRequest } from './term-messages.ts'
import { type LoanDue, type Term, type TermNotifier, Terms, defaultTerms } from './terms.ts'

setLocale('pt-BR')
process.env.SUPPORT_COMPANY_NAME = 'Jacarandá'
process.env.SUPPORT_COMPANY_LEGAL_NAME = 'Jacarandá Comércio Ltda.'
process.env.SUPPORT_TIMEZONE = 'America/Sao_Paulo'

const OPERATOR = 'lucas@example.com'

async function setup() {
  const store = openStore(join(await mkdtemp(join(tmpdir(), 'terms-test-')), 'panel.db'))
  const mesh = { listDevices: async () => [], lastConnects: async () => ({}), systemInfo: async () => null, listGroups: async () => [] } as unknown as Mesh
  const fleet = new Fleet(mesh, store)
  const audit = new Audit(store, 'panel')
  const inventory = new Inventory(store, fleet, audit)
  let now = new Date('2026-10-28T17:20:00Z')
  const terms = new Terms(store, audit, () => now)
  inventory.onHandOver((event) => terms.handOver(event))
  const sent: Term[] = []
  const reminded: Term[] = []
  const answered: Term[] = []
  const loans: LoanDue[] = []
  const problems: Term[] = []
  const notifier: TermNotifier = {
    send: async (term) => {
      sent.push(term)
      return term.personName === 'Sem Slack' ? null : { user: `U${term.personId}`, channel: `D${term.personId}`, ts: `${sent.length}.0` }
    },
    remind: async (term) => {
      reminded.push(term)
    },
    answered: async (term) => {
      answered.push(term)
    },
    loanDue: async (loan) => {
      loans.push(loan)
      return true
    },
    problem: async (term) => {
      problems.push(term)
    },
  }
  terms.notifier = notifier
  createPerson(store, { name: 'Heitor Vilela', email: OPERATOR }, OPERATOR)
  const diego = createPerson(store, { name: 'Otto Quintela', email: 'diego@example.com' }, OPERATOR)
  const caio = createPerson(store, { name: 'Ícaro Bellini', email: 'caio@example.com' }, OPERATOR)
  const nobody = createPerson(store, { name: 'Sem Slack', email: 'sem@example.com' }, OPERATOR)
  const turnOn = () => terms.save({ ...terms.settings(), enabled: true }, OPERATOR)
  return { store, inventory, terms, sent, reminded, answered, loans, problems, people: { diego, caio, nobody }, turnOn, travel: (to: string) => (now = new Date(to)) }
}

test('nothing goes to anyone while the term is off, and turning it on keeps the text version', async () => {
  const { inventory, terms, sent, people } = await setup()
  const id = await inventory.create({ kind: 'computer', tag: 'NW-0108', model: 'Dell Latitude 5440', serial: '7XK2L93' }, OPERATOR)
  await inventory.handOver(id, { personId: people.diego.id, kind: 'delivery' }, OPERATOR)

  assert.equal(terms.settings().enabled, false)
  assert.deepEqual(terms.forItem(id), [])
  assert.equal(sent.length, 0)

  const on = terms.save({ ...terms.settings(), enabled: true }, OPERATOR)
  assert.equal(on.version, 1)
  assert.equal(terms.save({ ...on, summary: `${on.summary} Texto novo do RH.` }, OPERATOR).version, 2)
  assert.equal(terms.save({ ...terms.settings(), enabled: false }, OPERATOR).version, 2)
})

test('a hand-over sends the term to who receives and the receipt to who returns, only to people the bot can reach', async () => {
  const { store, inventory, terms, sent, people, turnOn } = await setup()
  turnOn()
  const id = await inventory.create({ kind: 'computer', tag: 'NW-0108', model: 'Dell Latitude 5440', serial: '7XK2L93' }, OPERATOR, 'manual')
  await inventory.handOver(id, { personId: people.diego.id, kind: 'delivery' }, OPERATOR)
  await inventory.handOver(id, { personId: people.caio.id, kind: 'delivery', returnCondition: 'damaged', returnNote: 'tecla solta' }, OPERATOR)

  const [toCaio, fromDiego, toDiego] = terms.forItem(id)
  assert.equal(toCaio.kind, 'delivery')
  assert.equal(toCaio.status, 'pending')
  assert.equal(toCaio.itemLabel, 'NW-0108 · Dell Latitude 5440 · série 7XK2L93')
  assert.equal(toCaio.givenByName, 'Heitor Vilela')
  assert.equal(fromDiego.kind, 'return')
  assert.equal(fromDiego.status, 'sent')
  assert.equal(fromDiego.returnNote, 'tecla solta')
  assert.equal(toDiego.personName, 'Otto Quintela')
  assert.deepEqual([...terms.pendingItems()], [id])
  assert.equal(sent.length, 3)

  await inventory.handOver(id, { personId: people.nobody.id, kind: 'delivery' }, OPERATOR)
  assert.equal(terms.forItem(id)[0].status, 'not_sent')
  assert.equal(listAudit(store).filter((event) => event.action === 'inventory term sent').length, 2)
})

test('an imported item never sends a term, a hand-made delivery does', async () => {
  const { inventory, terms, people, turnOn } = await setup()
  turnOn()
  const imported = await inventory.create({ kind: 'monitor', tag: 'NW-0121', personId: people.diego.id }, OPERATOR, 'import')
  const manual = await inventory.create({ kind: 'monitor', tag: 'NW-0122', personId: people.diego.id }, OPERATOR)
  assert.deepEqual(terms.forItem(imported), [])
  assert.equal(terms.forItem(manual).length, 1)
})

test('only the person who received accepts, once, and the accepted term becomes a PDF', async () => {
  const { store, inventory, terms, answered, people, turnOn } = await setup()
  turnOn()
  const id = await inventory.create({ kind: 'computer', tag: 'NW-0108', model: 'Dell Latitude 5440 (2024)', personId: people.caio.id }, OPERATOR)
  const [term] = terms.forItem(id)

  await assert.rejects(terms.accept(term.id, 'U999'), /someone else/)
  assert.throws(() => terms.pdf(term.id), /not accepted/)
  const accepted = await terms.accept(term.id, `U${people.caio.id}`)
  await terms.accept(term.id, `U${people.caio.id}`)

  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.answeredAt, '2026-10-28T17:20:00.000Z')
  assert.equal(answered.length, 1)
  assert.equal(terms.pendingItems().size, 0)
  assert.equal(listAudit(store).filter((event) => event.action === 'inventory term accepted').length, 1)
  const pdf = terms.pdf(term.id)
  assert.equal(pdf.name, 'termo-nw-0108-icaro-bellini.pdf')
  const text = pdf.data.toString('latin1')
  assert.ok(text.startsWith('%PDF-1.4'))
  assert.ok(text.includes('(Termo de responsabilidade) Tj'))
  assert.ok(text.includes('Aceito por Ícaro Bellini pelo Slack em 28/10/2026 às 14:20 \\(horário de Brasília\\)'))
  assert.ok(text.includes('Dell Latitude 5440 \\(2024\\)'))
})

test('"Tem algo errado" marks the term and tells the IT operators once', async () => {
  const { inventory, problems, terms, people, turnOn } = await setup()
  turnOn()
  const id = await inventory.create({ kind: 'computer', tag: 'NW-0108', personId: people.caio.id }, OPERATOR)
  const [term] = terms.forItem(id)

  const reported = await terms.report(term.id, `U${people.caio.id}`)
  await terms.report(term.id, `U${people.caio.id}`)

  assert.equal(reported.status, 'problem')
  assert.deepEqual(
    problems.map((problem) => [problem.id, problem.status]),
    [[term.id, 'problem']],
  )
})

test('the bot reminds a pending term once after 2 days, and a loan the day before it ends', async () => {
  const { inventory, terms, reminded, loans, people, turnOn, travel } = await setup()
  turnOn()
  const notebook = await inventory.create({ kind: 'computer', tag: 'NW-0108', personId: people.caio.id }, OPERATOR)
  const headset = await inventory.create({ kind: 'peripheral', tag: 'NW-0140' }, OPERATOR)
  await inventory.handOver(headset, { personId: people.diego.id, kind: 'loan', dueOn: '2026-11-03' }, OPERATOR)

  travel('2026-10-30T17:00:00Z')
  await terms.tick()
  assert.equal(reminded.length, 0)
  travel('2026-10-30T17:21:00Z')
  await terms.tick()
  await terms.tick()
  assert.deepEqual(
    reminded.map((term) => term.itemId),
    [notebook, headset],
  )
  assert.equal(loans.length, 0)

  travel('2026-11-02T13:00:00Z')
  await terms.tick()
  await terms.tick()
  assert.deepEqual(
    loans.map((loan) => [loan.itemLabel, loan.dueOn]),
    [['NW-0140', '2026-11-03']],
  )
})

test('the Slack messages say who, what and what to tap', async () => {
  const { inventory, terms, people, turnOn } = await setup()
  turnOn()
  const id = await inventory.create({ kind: 'computer', tag: 'NW-0108', model: 'Dell Latitude 5440', personId: people.caio.id }, OPERATOR)
  const [term] = terms.forItem(id)

  const request = termRequest(term, 'Lucas')
  assert.equal(request.text, 'Oi, Ícaro! Lucas, do TI, registrou que você recebeu: NW-0108 · Dell Latitude 5440. Confirme o termo de responsabilidade.')
  assert.deepEqual(
    (request.blocks[2].elements as { action_id: string }[]).map((element) => element.action_id),
    ['term_accept', 'term_problem', 'term_read'],
  )
  const accepted = await terms.accept(term.id, `U${people.caio.id}`)
  assert.equal(JSON.stringify(termAnswered(accepted).blocks).includes('*Termo aceito* por Ícaro Bellini em 28/out às 14h20.'), true)
  assert.equal(
    JSON.stringify(returnReceipt({ ...term, kind: 'return', personName: 'Otto Quintela', returnCondition: 'ok' }, 'Lucas').blocks).includes('Conferido por Lucas: sem avaria.'),
    true,
  )
  assert.equal(
    loanReminder({ holdingId: 1, itemId: 1, itemLabel: 'NW-0140', personId: 1, personName: 'Otto Quintela', dueOn: '2026-11-03' }, new Date('2026-11-02T13:00:00Z')),
    'Oi, Otto! O empréstimo do NW-0140 termina amanhã, 3/nov. Combine a devolução com o TI. Se precisar de mais tempo, responda aqui.',
  )
})

test('a long text breaks into lines and pages a PDF reader opens', () => {
  const pdf = textPdf(
    'Termo',
    Array.from({ length: 80 }, (_, index) => `Parágrafo ${index + 1} com texto comprido o bastante para quebrar em mais de uma linha dentro da margem da página.`),
  )
  const text = pdf.toString('latin1')
  assert.equal(Number(/\/Count (\d+)/.exec(text)![1]), 6)
  assert.ok(text.trimEnd().endsWith('%%EOF'))
  const offset = Number(/startxref\n(\d+)/.exec(text)![1])
  assert.equal(text.slice(offset, offset + 4), 'xref')
})

test('in pt-BR with the company configured, the default term keeps the exact text it always had', () => {
  const defaults = defaultTerms()
  assert.equal(
    defaults.summary,
    'Recebi da Jacarandá o item acima, em bom estado, para usar no trabalho. Vou cuidar dele, avisar o TI se quebrar, sumir ou for roubado, e devolver quando a empresa pedir ou quando eu sair.',
  )
  const body = defaults.body.split('\n')
  assert.equal(body.length, 6)
  assert.equal(body[0], '1. Recebi da Jacarandá Comércio Ltda. o item descrito neste termo, em bom estado de funcionamento, para usar no meu trabalho.')
  assert.equal(body[5], '6. O aceite pelo Slack vale como a minha assinatura: fica registrado quem aceitou, quando e qual versão deste texto.')
  assert.equal(defaults.draft, true)
})

test('in English the term, its Slack messages and its PDF are in English and name the configured company', async () => {
  setLocale('en')
  process.env.SUPPORT_COMPANY_NAME = 'Acme'
  delete process.env.SUPPORT_COMPANY_LEGAL_NAME
  try {
    const defaults = defaultTerms()
    assert.match(defaults.summary, /^I received the item above from Acme, in good condition, to use for work\./)
    assert.match(defaults.body, /^1\. I received from Acme the item described in this agreement/)
    const { inventory, terms, people, turnOn } = await setup()
    assert.equal(terms.settings().draft, true)
    turnOn()
    const id = await inventory.create({ kind: 'computer', tag: 'NW-0108', model: 'Dell Latitude 5440', serial: '7XK2L93', personId: people.caio.id }, OPERATOR)
    const [term] = terms.forItem(id)
    assert.equal(term.itemLabel, 'NW-0108 · Dell Latitude 5440 · serial 7XK2L93')
    assert.equal(
      termRequest(term, 'Lucas').text,
      'Hi, Ícaro! Lucas, from IT, recorded that you received: NW-0108 · Dell Latitude 5440 · serial 7XK2L93. Please confirm the responsibility agreement.',
    )
    const accepted = await terms.accept(term.id, `U${people.caio.id}`)
    assert.ok(JSON.stringify(termAnswered(accepted).blocks).includes('*Agreement accepted* by Ícaro Bellini on Oct 28 at 2:20 PM.'))
    assert.equal(
      loanReminder({ holdingId: 1, itemId: 1, itemLabel: 'NW-0140', personId: 1, personName: 'Otto Quintela', dueOn: '2026-11-03' }, new Date('2026-11-02T13:00:00Z')),
      'Hi, Otto! Your loan of NW-0140 ends tomorrow, Nov 3. Arrange the return with IT. If you need more time, reply here.',
    )
    const pdf = terms.pdf(term.id)
    assert.equal(pdf.name, 'agreement-nw-0108-icaro-bellini.pdf')
    assert.ok(pdf.data.toString('latin1').includes('Accepted by Ícaro Bellini on Slack on 10/28/2026 at 2:20 PM \\(America/Sao_Paulo\\)'))
  } finally {
    setLocale('pt-BR')
    process.env.SUPPORT_COMPANY_NAME = 'Jacarandá'
    process.env.SUPPORT_COMPANY_LEGAL_NAME = 'Jacarandá Comércio Ltda.'
  }
})
