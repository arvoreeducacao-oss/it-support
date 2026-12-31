import type { PropolisRequest, ReadRequest } from './propolis.ts'

export type RequestScope = { request: PropolisRequest; slackId: string; channel: string; threadTs: string }

export type ScopeDeps = {
  read: ReadRequest
  board: string
  directMessageWith: (user: string) => Promise<string | null>
}

const REQUEST_ID = /^[A-Za-z][A-Za-z0-9]{0,15}-[0-9]{1,9}$/

export class ScopeRefused extends Error {}

export async function scopeFor(deps: ScopeDeps, id: string): Promise<RequestScope> {
  const wanted = id.trim()
  if (!REQUEST_ID.test(wanted)) throw new ScopeRefused(`"${id}" is not a request id like TI-12.`)
  const request = await deps.read(wanted).catch(() => null)
  if (!request) throw new ScopeRefused(`Request ${wanted} was not found.`)
  if (request.board.toLowerCase() !== deps.board.toLowerCase()) throw new ScopeRefused(`Request ${wanted} is not on the IT board.`)
  if (request.stage === 'done') throw new ScopeRefused(`Request ${wanted} is closed.`)
  if (!request.requesterSlackId || !request.slack || request.slack.source !== 'dm') {
    throw new ScopeRefused(`Request ${wanted} did not come from a direct message to the IT bot, so the IT tools cannot act for its requester.`)
  }
  const channel = await deps.directMessageWith(request.requesterSlackId).catch(() => null)
  if (!channel || channel !== request.slack.channel) {
    throw new ScopeRefused(`The conversation of request ${wanted} is not a direct message with its requester, so the IT tools cannot act for it.`)
  }
  return { request, slackId: request.requesterSlackId, channel: request.slack.channel, threadTs: request.slack.threadTs }
}
