import pkg from '@slack/bolt'
import type { Approvals } from './api/approvals.ts'
import type { Enrollments } from './api/enrollments.ts'
import type { Fleet } from './api/fleet.ts'
import type { GuardWatch, Guards } from './api/guard.ts'
import { HttpError } from './api/http.ts'
import type { Inventory } from './api/inventory.ts'
import { knowledgeFor } from './api/knowledge.ts'
import { Parts } from './api/parts.ts'
import { findPerson, findPersonByEmail } from './api/people.ts'
import { OPERATORS, REQUESTERS, canAsk, isOperator } from './audience.ts'
import type { Audit } from './audit.ts'
import { aiRunsCommands, remoteAccess } from './autonomy.ts'
import { companyName, messages } from './i18n.ts'
import { installerTools } from './installer-tool.ts'
import { PendingApprovals, catalogTools, itTools } from './mcp/it-tools.ts'
import { PolenIdentity, polenIdentityFromEnv } from './mcp/polen-identity.ts'
import { propolisFromEnv, propolisReader } from './mcp/propolis.ts'
import { scopeFor } from './mcp/scope.ts'
import { startMcpServer } from './mcp/server.ts'
import { type ChatClient, OperatorAlerts } from './operator-alerts.ts'
import { SlackRelay, relayConfig } from './relay.ts'
import type { Outbox, OutgoingFile, Requester } from './requester.ts'
import { type Identity, SlackDirectory, ownAccounts, slackAccountTools } from './slack-accounts.ts'
import { type SlackUser, type Workspace, answerTopLevelDirectMessages, belongsToWorkspace, logIncomingMessages } from './slack-handlers.ts'
import type { Store } from './store.ts'
import { loanReminder, returnReceipt, termAnswered, termReminder, termRequest } from './term-messages.ts'
import type { Terms } from './terms.ts'
import { TicketsRelay, ticketsRelayConfig } from './tickets-relay.ts'
import { vpnServicesFromEnv, vpnTools } from './vpn-tools.ts'

const { App, Assistant, LogLevel } = pkg

const TICK_MS = 60_000
const MEMBER_CHECK_MS = 10 * 60_000

export type SlackServices = {
  store: Store
  fleet: Fleet
  approvals: Approvals
  terms: Terms
  inventory: Inventory
  audit: Audit
  guards: Guards
  guardWatch?: GuardWatch
  enrollments: Enrollments
  panelUrl: string
  androidAppLink: () => string
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing variable ${name}`)
  return value
}

export async function startSlack(services: SlackServices): Promise<void> {
  const { store, fleet, approvals, terms, inventory, audit, guards, guardWatch, enrollments, panelUrl } = services
  const parts = new Parts(store, audit)
  const botToken = required('SLACK_BOT_TOKEN')
  const app = new App({ token: botToken, appToken: required('SLACK_APP_TOKEN'), socketMode: true, logLevel: LogLevel.INFO })
  const relayConfiguration = relayConfig()
  const relay = relayConfiguration ? new SlackRelay(relayConfiguration) : null
  logIncomingMessages(app)

  const post = (channel: string, text: string, extra: Record<string, unknown> = {}) =>
    app.client.chat.postMessage({ channel, text, unfurl_links: false, unfurl_media: false, ...extra })

  const ticketsRelayConfiguration = ticketsRelayConfig()
  const ticketsRelay = ticketsRelayConfiguration
    ? TicketsRelay.fromConfig(ticketsRelayConfiguration, async (channel, threadTs) => {
        await post(channel, messages().slack.ticketsRelayFailed, { thread_ts: threadTs })
      })
    : null
  if (ticketsRelay) {
    app.use(async ({ body, next }) => {
      const event = (body as { event?: Parameters<TicketsRelay['handle']>[1] }).event
      if (await ticketsRelay.handle(body as object, event)) return
      await next()
    })
  }

  const identity = await app.client.auth.test({ token: botToken })
  const workspace: Workspace = { teamId: String(identity.team_id ?? ''), enterpriseId: identity.enterprise_id ? String(identity.enterprise_id) : null }
  const members = new Map<string, { member: boolean; at: number }>()
  async function isMember(user: string): Promise<boolean> {
    const known = members.get(user)
    if (known && Date.now() - known.at < MEMBER_CHECK_MS) return known.member
    const found = await app.client.users
      .info({ user })
      .then(({ user: info }) => info as SlackUser | undefined)
      .catch(() => null)
    const member = belongsToWorkspace(found, workspace)
    members.set(user, { member, at: Date.now() })
    return member
  }

  async function refusal(user: string): Promise<string | null> {
    if (!(await isMember(user))) return messages().slack.outside(companyName())
    return canAsk(user) ? null : messages().slack.notYet
  }

  const profiles = new Map<string, { name: string | null; email: string | null }>()
  async function slackProfile(user: string) {
    const cached = profiles.get(user)
    if (cached) return cached
    const profile = await app.client.users
      .info({ user })
      .then(({ user: found }) => ({ name: found?.profile?.real_name || found?.real_name || found?.name || null, email: found?.profile?.email?.toLowerCase() || null }))
      .catch(() => ({ name: null, email: null }))
    profiles.set(user, profile)
    return profile
  }

  async function requesterFor(user: string): Promise<Requester> {
    const operator = isOperator(user)
    const profile = await slackProfile(user)
    const known = store.prepare('SELECT id, name FROM people WHERE slack_id = ?').get(user) as { id: number; name: string } | undefined
    if (known) return { slackId: user, personId: known.id, name: known.name, operator, slackEmail: profile.email }
    const byEmail = profile.email ? findPersonByEmail(store, profile.email) : undefined
    const matches = byEmail && (!byEmail.slackId || byEmail.slackId === user)
    return { slackId: user, personId: matches ? byEmail.id : null, name: matches ? byEmail.name : profile.name, operator, slackEmail: profile.email }
  }

  async function ownerEmailOf(deviceId: string): Promise<string | null> {
    const device = await fleet.get(deviceId).catch(() => null)
    return device?.person ? (findPerson(store, device.person.id)?.email ?? null) : null
  }

  function operatorFor(user: string): string {
    const known = store.prepare('SELECT email FROM people WHERE slack_id = ? AND email IS NOT NULL').get(user) as { email: string } | undefined
    return known?.email ?? `<@${user}>`
  }

  const directory = new SlackDirectory((cursor) => app.client.users.list({ limit: 200, ...(cursor ? { cursor } : {}) }))
  const identityOf = (requester: Requester): Identity => ({
    slackId: requester.slackId,
    emails: [requester.slackEmail, requester.personId ? findPerson(store, requester.personId)?.email : null].filter((email): email is string => !!email),
    name: requester.name,
  })
  const remote = remoteAccess()
  const vpn = vpnServicesFromEnv()
  if (!remote) console.log('SUPPORT_REMOTE_ACCESS=off; device tools are off')
  console.log(`VPN tools: pritunl ${vpn.pritunl ? 'on' : 'off'}, cloudflare ${vpn.zeroTrust ? 'on' : 'off'}`)
  const vpnToolsFor = (requester: Requester, out: Outbox, channel: string) => {
    const people = [
      requester.personId ? findPerson(store, requester.personId) : undefined,
      requester.slackEmail ? findPersonByEmail(store, requester.slackEmail) : undefined,
    ].filter((person) => person !== undefined)
    return vpnTools({
      ...vpn,
      email: requester.slackEmail ?? null,
      otherEmails: async () => {
        const identity = identityOf(requester)
        const accounts = ownAccounts(await directory.accounts(), identity).filter(({ by }) => by !== 'name')
        return [...identity.emails, ...accounts.flatMap(({ account }) => (account.email ? [account.email] : []))]
      },
      privateChat: channel.startsWith('D'),
      actor: operatorFor(requester.slackId),
      area: people.find((person) => person.area)?.area ?? null,
      leftCompany: people.some((person) => person.status === 'left'),
      linksToday: (email) =>
        (
          store
            .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'vpn link sent' AND detail LIKE ? AND at >= ?")
            .get(`${email} · %`, new Date(Date.now() - 24 * 60 * 60_000).toISOString()) as { n: number }
        ).n,
      audit,
      reply: out.reply,
      replyWithFiles: out.replyWithFiles,
    })
  }

  const installerToolsFor = remote
    ? (requester: Requester, out: Outbox, channel: string) =>
        installerTools({
          privateChat: channel.startsWith('D'),
          start: (input, by) => enrollments.start(input, by),
          personId: requester.personId,
          by: (requester.personId ? findPerson(store, requester.personId)?.email : null) ?? `<@${requester.slackId}>`,
          appUrl: services.androidAppLink(),
          reply: out.reply,
          replyWithImages: out.replyWithImages,
        })
    : undefined

  function threadOutbox(channel: string, threadTs: string): Outbox {
    const upload = async (reply: string, files: OutgoingFile[]) => {
      await app.client.filesUploadV2({
        channel_id: channel,
        thread_ts: threadTs,
        initial_comment: reply,
        file_uploads: files.map((file) => ({
          file: Buffer.from(file.data),
          filename: file.filename,
          title: file.title,
          ...(file.altText ? { alt_text: file.altText } : {}),
        })),
      })
    }
    return {
      reply: async (reply) => {
        await post(channel, reply, { thread_ts: threadTs })
      },
      replyWithImages: (reply, images) => upload(reply, images.map((image) => ({ ...image, altText: `QR ${image.title}` }))),
      replyWithFiles: upload,
    }
  }

  async function unrelayed(user: string, channel: string, threadTs: string, mention = false) {
    const refused = await refusal(user)
    if (refused) {
      await post(channel, refused, { thread_ts: threadTs })
      return
    }
    if (mention && ticketsRelay) {
      await post(channel, messages().slack.askInDirectMessage, { thread_ts: threadTs })
      return
    }
    console.error('a message reached the bot without TICKETS_RELAY_URL; it was not handed to the request board')
    await post(channel, messages().slack.requestsOnBoard, { thread_ts: threadTs })
  }

  async function nameOf(who: string): Promise<string> {
    const slack = /^<@([A-Z0-9]+)>$/.exec(who)?.[1]
    if (slack) return (await requesterFor(slack)).name?.split(' ')[0] ?? who
    const person = who.includes('@') ? findPersonByEmail(store, who) : undefined
    return person?.name.split(' ')[0] ?? who.split('@')[0]
  }

  const chat: ChatClient = {
    openDm: async (user) => {
      const opened = await app.client.conversations.open({ users: user })
      if (!opened.channel?.id) throw new Error('no DM channel')
      return opened.channel.id
    },
    post: async (channel, text, blocks, threadTs) =>
      (await post(channel, text, { ...(blocks ? { blocks } : {}), ...(threadTs ? { thread_ts: threadTs } : {}) })).ts,
    update: async (channel, ts, text, blocks) => {
      await app.client.chat.update({ channel, ts, text, ...(blocks ? { blocks } : {}) })
    },
  }

  const alerts = new OperatorAlerts({ client: chat, operators: [...OPERATORS], panelUrl, nameOf })

  if (guardWatch) {
    guardWatch.notifier = (lost) => alerts.guardLost(lost)
    guardWatch.outsideNotifier = (outside) => alerts.guardOutside(outside)
  }

  approvals.listen({
    requested: (approval) => alerts.approvalRequested(approval),
    decided: (approval, decision) => alerts.approvalDecided(approval, decision),
  })

  const assistant = new Assistant({
    threadStarted: async ({ event, say, setSuggestedPrompts }) => {
      const user = event.assistant_thread.user_id
      const refused = await refusal(user)
      if (refused) {
        await say(refused)
        return
      }
      const { slack } = messages()
      await say(slack.welcome)
      await setSuggestedPrompts({ title: slack.examples, prompts: slack.prompts })
    },
    userMessage: async ({ message }) => {
      const m = message as { user?: string; channel: string; thread_ts?: string; ts: string }
      if (!m.user) return
      await unrelayed(m.user, m.channel, m.thread_ts ?? m.ts)
    },
  })

  app.assistant(assistant)

  answerTopLevelDirectMessages(app, async ({ channel, threadTs, user }) => {
    await unrelayed(user, channel, threadTs)
    return null
  })

  app.event('app_mention', async ({ event, body }) => {
    const e = event as { user?: string; channel: string; ts: string; thread_ts?: string }
    if (relay?.owns(e.channel)) {
      if (!(await relay.forward(body))) await post(e.channel, messages().slack.relayFailed, { thread_ts: e.thread_ts ?? e.ts })
      return
    }
    if (!e.user) return
    await unrelayed(e.user, e.channel, e.thread_ts ?? e.ts, true)
  })

  for (const actionId of relay?.actions ?? []) {
    app.action(actionId, async ({ ack, body, respond: respondToAction }) => {
      await ack()
      if (!relay?.owns((body as { channel?: { id?: string } }).channel?.id)) return
      if (!(await relay.forward(body))) await respondToAction({ replace_original: false, response_type: 'ephemeral', text: messages().slack.relayFailed })
    })
  }

  for (const actionId of ['approve', 'reject'] as const) {
    app.action(actionId, async ({ ack, body, respond: respondToAction }) => {
      await ack()
      const b = body as { user: { id: string }; actions: { value: string }[] }
      const id = b.actions[0]?.value
      if (!isOperator(b.user.id)) {
        await respondToAction({ replace_original: false, text: messages().slack.onlyOperatorDecides })
        return
      }
      try {
        approvals.decide(id ?? '', actionId === 'approve', `<@${b.user.id}>`)
      } catch (error) {
        const own = error instanceof HttpError && error.status === 403
        await respondToAction({ replace_original: false, text: own ? messages().slack.ownApproval : messages().slack.alreadyDecided })
      }
    })
  }

  app.action('open_panel', async ({ ack }) => {
    await ack()
  })

  const reachable = (personId: number): string | null => {
    const person = store.prepare('SELECT slack_id FROM people WHERE id = ?').get(personId) as { slack_id: string | null } | undefined
    return person?.slack_id && canAsk(person.slack_id) ? person.slack_id : null
  }

  terms.notifier = {
    send: async (term) => {
      const user = reachable(term.personId)
      if (!user) return null
      const channel = await chat.openDm(user)
      const message = term.kind === 'delivery' ? termRequest(term, await nameOf(term.givenBy)) : returnReceipt(term, await nameOf(term.givenBy))
      const ts = await chat.post(channel, message.text, message.blocks)
      return ts ? { user, channel, ts } : null
    },
    remind: async (term) => {
      if (!term.slackChannel || !term.slackTs) return
      await post(term.slackChannel, termReminder(term), { thread_ts: term.slackTs, reply_broadcast: true })
    },
    answered: async (term) => {
      if (!term.slackChannel || !term.slackTs) return
      const message = termAnswered(term)
      await chat.update(term.slackChannel, term.slackTs, message.text, message.blocks)
    },
    loanDue: async (loan) => {
      const user = reachable(loan.personId)
      if (!user) return false
      await post(await chat.openDm(user), loanReminder(loan))
      return true
    },
    problem: (term) => alerts.termProblem(term),
  }

  for (const [actionId, answer] of [
    ['term_accept', (id: number, user: string) => terms.accept(id, user)],
    ['term_problem', (id: number, user: string) => terms.report(id, user)],
  ] as const) {
    app.action(actionId, async ({ ack, body, respond: respondToAction }) => {
      await ack()
      const b = body as { user: { id: string }; actions: { value: string }[] }
      try {
        await answer(Number(b.actions[0]?.value), b.user.id)
      } catch {
        await respondToAction({ replace_original: false, text: messages().slack.termOfSomeoneElse })
      }
    })
  }

  app.action('term_read', async ({ ack, body, respond: respondToAction }) => {
    await ack()
    const b = body as { actions: { value: string }[] }
    const id = Number(b.actions[0]?.value)
    const term = Number.isInteger(id) ? terms.get(id) : null
    if (term) await respondToAction({ replace_original: false, text: messages().slack.termFull(term.version, term.body) })
  })

  setInterval(() => {
    void terms.tick().catch((error: unknown) => console.error('term tick failed', error))
  }, TICK_MS).unref()

  const mcpPort = Number(process.env.MCP_PORT ?? '')
  if (Number.isInteger(mcpPort) && mcpPort > 0) {
    const identityConfig = polenIdentityFromEnv()
    const propolis = propolisFromEnv()
    const serviceKey = process.env.MCP_SERVICE_KEY?.trim() ?? ''
    if (!identityConfig || !propolis || serviceKey.length < 32) {
      console.error('MCP_PORT is set but the service key, the Polen identity or the Propolis settings are missing; the IT tools MCP stays off')
    } else {
      const polen = new PolenIdentity(identityConfig)
      const read = propolisReader(propolis)
      const pending = new PendingApprovals()
      const toolDeps = {
        fleet,
        audit,
        guards,
        approvals,
        remote,
        autonomous: aiRunsCommands(),
        requesterFor,
        outbox: threadOutbox,
        vpnTools: vpnToolsFor,
        installerTools: installerToolsFor,
        accountTools: (requester: Requester) => slackAccountTools(directory, identityOf(requester)),
        knowledge: (personId: number) => knowledgeFor(store, inventory, parts, personId),
        ownerEmailOf,
      }
      startMcpServer(
        {
          serviceKey,
          verify: (authorization) => polen.verify(authorization),
          scope: (id) =>
            scopeFor(
              {
                read,
                board: propolis.board,
                directMessageWith: async (user) => {
                  const opened = await app.client.conversations.open({ users: user, return_im: true })
                  return opened.ok ? ((opened.channel as { id?: string } | undefined)?.id ?? null) : null
                },
              },
              id,
            ),
          tools: (scope) => itTools({ ...toolDeps, pending }, scope),
          catalog: () => catalogTools(toolDeps),
          audit,
        },
        mcpPort,
        process.env.MCP_HOST?.trim() || '0.0.0.0',
      )
    }
  }

  await app.start()
  console.log(`support bot running; operators: ${OPERATORS.size}; open to: ${REQUESTERS.has('*') ? 'everyone' : `${REQUESTERS.size} more`}`)
  if (relayConfiguration) console.log(`relaying ${relayConfiguration.channels.size} channel(s) and ${relayConfiguration.actions.length} action(s)${relayConfiguration.secret ? '' : '; SLACK_RELAY_SECRET is missing, so nothing is sent'}`)
}
