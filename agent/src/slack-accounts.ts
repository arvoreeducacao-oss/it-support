import { tool } from 'ai'
import { z } from 'zod'

export type SlackMember = {
  id?: string
  name?: string
  real_name?: string
  deleted?: boolean
  is_bot?: boolean
  is_app_user?: boolean
  is_admin?: boolean
  is_owner?: boolean
  is_restricted?: boolean
  updated?: number
  profile?: { real_name?: string; display_name?: string; email?: string }
}

export type SlackAccount = {
  id: string
  name: string | null
  email: string | null
  deactivated: boolean
  guest: boolean
  admin: boolean
  bot: boolean
  updatedAt: string | null
}

export type MemberPage = { members?: SlackMember[]; response_metadata?: { next_cursor?: string } }

const DIRECTORY_MS = 10 * 60_000
const SHOWN = 10
const ADMINS_SHOWN = 10

export function toAccount(member: SlackMember): SlackAccount | null {
  if (!member.id) return null
  return {
    id: member.id,
    name: member.profile?.real_name || member.real_name || member.profile?.display_name || member.name || null,
    email: member.profile?.email?.toLowerCase() || null,
    deactivated: member.deleted === true,
    guest: member.is_restricted === true,
    admin: member.is_admin === true || member.is_owner === true,
    bot: member.is_bot === true || member.is_app_user === true || member.id === 'USLACKBOT',
    updatedAt: member.updated ? new Date(member.updated * 1000).toISOString().slice(0, 10) : null,
  }
}

export class SlackDirectory {
  private cached: { at: number; accounts: SlackAccount[] } | null = null

  constructor(
    private readonly page: (cursor: string | undefined) => Promise<MemberPage>,
    private readonly now: () => number = Date.now,
  ) {}

  async accounts(): Promise<SlackAccount[]> {
    if (this.cached && this.now() - this.cached.at < DIRECTORY_MS) return this.cached.accounts
    const accounts: SlackAccount[] = []
    let cursor: string | undefined
    do {
      const page = await this.page(cursor)
      for (const member of page.members ?? []) {
        const account = toAccount(member)
        if (account && !account.bot) accounts.push(account)
      }
      cursor = page.response_metadata?.next_cursor || undefined
    } while (cursor)
    this.cached = { at: this.now(), accounts }
    return accounts
  }
}

function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim()
}

function nameWords(name: string | null): string[] {
  return fold(name ?? '')
    .split(/\s+/)
    .filter((word) => word.length > 1)
}

function within(part: string[], whole: string[]): boolean {
  return part.length >= 2 && part.every((word) => whole.includes(word))
}

export type Identity = { slackId: string; emails: string[]; name: string | null }

export type OwnAccount = { account: SlackAccount; by: 'self' | 'email' | 'name' }

export function ownAccounts(accounts: SlackAccount[], identity: Identity): OwnAccount[] {
  const self = accounts.find((account) => account.id === identity.slackId)
  const emails = new Set([...identity.emails, self?.email ?? ''].map(fold).filter(Boolean))
  const locals = new Set([...emails].map((email) => email.split('@')[0]))
  const names = [identity.name, self?.name ?? null].map(nameWords).filter((words) => words.length >= 2)
  const shared = (words: string[]) => Math.max(0, ...names.map((name) => words.filter((word) => name.includes(word)).length))
  const sameOwner = (email: string, words: string[]) => emails.has(fold(email)) || (locals.has(fold(email).split('@')[0]) && shared(words) >= 2)
  const found: OwnAccount[] = []
  for (const account of accounts) {
    if (account.id === identity.slackId) found.push({ account, by: 'self' })
    else if (account.email && sameOwner(account.email, nameWords(account.name))) found.push({ account, by: 'email' })
    else {
      const words = nameWords(account.name)
      if (names.some((name) => within(words, name) || within(name, words))) found.push({ account, by: 'name' })
    }
  }
  return found
}

export function describeAccount({ account, by }: OwnAccount): string {
  return [
    `- ${account.name ?? '(no name)'} (${account.id})`,
    by === 'name' ? 'same name only, email not shown' : (account.email ?? 'no email visible'),
    account.deactivated ? 'DEACTIVATED' : 'active',
    account.guest ? 'guest' : null,
    account.admin ? 'Slack admin' : null,
    account.updatedAt ? `profile last changed ${account.updatedAt}` : null,
    by === 'self' ? 'this is the account writing to you' : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

export function slackAccountTools(directory: SlackDirectory, identity: Identity) {
  return {
    find_my_slack_accounts: tool({
      description:
        "Look up the Slack accounts of the person writing to you: the one they write from and any other account, deactivated ones included, with their email, the same email name before the @ and the same name, or the same name. Use it for duplicate accounts. " +
        'It also lists the Slack admins, the only people who can merge or deactivate an account or change its email. Read only; it never looks up anyone else.',
      inputSchema: z.object({}),
      execute: async () => {
        let accounts: SlackAccount[]
        try {
          accounts = await directory.accounts()
        } catch (error) {
          return `Slack could not be read: ${error instanceof Error ? error.message : String(error)}`
        }
        const found = ownAccounts(accounts, identity)
        const admins = accounts.filter((account) => account.admin && !account.deactivated)
        const adminLine = admins.length
          ? `Slack admins: ${admins
              .slice(0, ADMINS_SHOWN)
              .map((account) => account.name ?? account.id)
              .join(', ')}${admins.length > ADMINS_SHOWN ? ` and ${admins.length - ADMINS_SHOWN} more` : ''}.`
          : 'Slack shows no admin.'
        if (found.length === 0) return ['Slack shows no account of this person.', adminLine].join('\n')
        return [
          "This person's Slack accounts:",
          ...found.slice(0, SHOWN).map(describeAccount),
          ...(found.length > SHOWN ? [`… and ${found.length - SHOWN} more.`] : []),
          adminLine,
        ].join('\n')
      },
    }),
  }
}
