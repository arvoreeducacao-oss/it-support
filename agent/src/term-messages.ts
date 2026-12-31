import { messages } from './i18n.ts'
import type { Blocks } from './operator-alerts.ts'
import { type LoanDue, type Term, localClock } from './terms.ts'
import { localDay } from './zone.ts'

type Block = Blocks[number]

export type SlackBody = { text: string; blocks: Blocks }

const firstName = (name: string) => name.split(' ')[0]
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const section = (text: string): Block => ({ type: 'section', text: { type: 'mrkdwn', text } })
const context = (text: string): Block => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] })
const button = (actionId: string, value: number, text: string, primary = false): Block => ({
  type: 'button',
  action_id: actionId,
  value: String(value),
  text: { type: 'plain_text', text },
  ...(primary ? { style: 'primary' } : {}),
})

export function shortDay(day: string): string {
  const { format } = messages()
  const [, month, date] = day.split('-').map(Number)
  return format.dayMonth(date, format.months[month - 1])
}

function stampDay(iso: string): string {
  return shortDay(localDay(new Date(iso)))
}

function stamp(iso: string): string {
  const { format } = messages()
  return format.at(stampDay(iso), format.shortClock(localClock(iso)))
}

function termCard(term: Term): string {
  return messages().termMessages.card(escape(term.itemLabel), escape(term.summary))
}

export function termRequest(term: Term, giver: string): SlackBody {
  const text = messages().termMessages
  const hello = text.hello(firstName(term.personName), giver)
  return {
    text: text.requestText(hello, term.itemLabel),
    blocks: [
      section(escape(hello)),
      section(termCard(term)),
      {
        type: 'actions',
        elements: [
          button('term_accept', term.id, text.accept, true),
          button('term_problem', term.id, text.problem),
          button('term_read', term.id, text.read),
        ],
      },
    ],
  }
}

export function termAnswered(term: Term): SlackBody {
  const text = messages().termMessages
  const result = term.status === 'accepted' ? section(text.accepted(escape(term.personName), stamp(term.answeredAt!))) : section(text.reported)
  return {
    text: term.status === 'accepted' ? text.acceptedText(term.itemLabel) : text.reportedText(term.itemLabel),
    blocks: [section(termCard(term)), result, context(text.version(term.version))],
  }
}

export function termReminder(term: Term): string {
  return messages().termMessages.reminder(firstName(term.personName), term.itemLabel)
}

export function returnReceipt(term: Term, receiver: string): SlackBody {
  const { termMessages: text, terms } = messages()
  const hello = text.receiptHello(firstName(term.personName))
  const condition = term.returnCondition === 'damaged' ? terms.conditionDamaged(escape(term.returnNote ?? '')) : terms.conditionOk
  return {
    text: text.receiptText(hello, term.itemLabel),
    blocks: [section(escape(hello)), section(text.receipt(escape(term.itemLabel), stampDay(term.createdAt), escape(receiver), condition)), context(text.receiptPdf)],
  }
}

export function loanReminder(loan: LoanDue, now = new Date()): string {
  const { format, termMessages } = messages()
  const when = localDay(now) === loan.dueOn ? format.today(shortDay(loan.dueOn)) : format.tomorrow(shortDay(loan.dueOn))
  return termMessages.loan(firstName(loan.personName), loan.itemLabel, when)
}
