import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import { type GuardKind, type GuardRequest, api, deviceSegment, isWaiting } from './api.ts'

export type GrantRequest =
  | { scope: 'device'; deviceId: string; detail: string }
  | { scope: 'screen'; deviceId: string }
  | { scope: 'enroll'; group: 'phone' | 'test' }
  | { scope: 'key'; approve: string }
  | { scope: 'key'; revoke: string }
  | { scope: 'identity'; personId: number; email: string | null; slackId: string | null }

export type SignedGrant = { grant: string; credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string }

let signsActions = false

export function setActionSigning(on: boolean): void {
  signsActions = on
}

export type GuardOutcome = 'refused' | 'expired' | 'cancelled'

export class GuardStopped extends Error {
  constructor(readonly outcome: GuardOutcome) {
    super(outcome)
  }
}

export type GuardHost = {
  ask: (deviceId: string, kind: GuardKind, reason: string) => Promise<string | null>
  wait: (deviceId: string, request: GuardRequest) => Promise<GuardRequest>
}

let guardHost: GuardHost | null = null

export function setGuardHost(host: GuardHost | null): void {
  guardHost = host
}

const SIGNATURE_MARGIN_MS = 10_000

async function waitForPerson(deviceId: string, request: GuardRequest): Promise<GuardRequest> {
  if (!guardHost) throw new GuardStopped('cancelled')
  return guardHost.wait(deviceId, request)
}

export async function devicePost<T>(deviceId: string, action: string, detail: string, body: Record<string, unknown> = {}, reason = detail): Promise<T> {
  const path = `/api/devices/${deviceSegment(deviceId)}/${action}`
  const why = guardHost ? await guardHost.ask(deviceId, action === 'ask' ? 'ai' : 'device', reason) : null
  if (!signsActions) return api.post<T>(path, body)
  const grant = await signGrant({ scope: 'device', deviceId, detail })
  const first = await api.post<T>(path, { ...body, grant, ...(why ? { reason: why } : {}) })
  if (!isWaiting(first)) return first
  const approved = await waitForPerson(deviceId, first.waiting)
  return api.post<T>(path, { ...body, guardRequest: approved.id })
}

export async function confirmDevice<T>(path: string, deviceId: string, installGuard: boolean, body: Record<string, unknown> = {}): Promise<T> {
  if (!installGuard || !signsActions) return api.post<T>(path, body)
  const grant = await signGrant({ scope: 'device', deviceId, detail: 'guard install' })
  return api.post<T>(path, { ...body, grant })
}

export async function startManagedEnrollment<T>(body: Record<string, unknown>, group: 'phone' | 'test'): Promise<T> {
  if (!signsActions) return api.post<T>('/api/enrollments', { ...body, managed: true })
  const grant = await signGrant({ scope: 'enroll', group })
  return api.post<T>('/api/enrollments', { ...body, managed: true, grant })
}

export async function assignDevice(deviceId: string, personId: number | null): Promise<void> {
  const path = `/api/devices/${deviceSegment(deviceId)}/person`
  if (!signsActions) {
    await api.put(path, { personId })
    return
  }
  const grant = await signGrant({ scope: 'device', deviceId, detail: `owner:${personId ?? 'stock'}` })
  await api.put(path, { personId, grant })
}

export async function updatePerson<T>(personId: number, body: { email: string; slackId: string } & Record<string, unknown>, identityChanged: boolean): Promise<T> {
  const path = `/api/people/${personId}`
  if (!identityChanged || !signsActions) return api.put<T>(path, body)
  const grant = await signGrant({ scope: 'identity', personId, email: body.email || null, slackId: body.slackId || null })
  return api.put<T>(path, { ...body, grant })
}

export async function forgetGuard(deviceId: string): Promise<void> {
  const path = `/api/devices/${deviceSegment(deviceId)}/guard/forget`
  if (!signsActions) {
    await api.post(path, {})
    return
  }
  const grant = await signGrant({ scope: 'device', deviceId, detail: 'guard forget' })
  await api.post(path, { grant })
}

export async function screenTicket(deviceId: string, reason = ''): Promise<string | null> {
  const path = `/api/devices/${deviceSegment(deviceId)}/screen-ticket`
  const why = guardHost ? await guardHost.ask(deviceId, 'screen', reason) : null
  if (!signsActions) return null
  const grant = await signGrant({ scope: 'screen', deviceId })
  const first = await api.post<{ ticket: string }>(path, { grant, ...(why ? { reason: why } : {}) })
  if (!isWaiting(first)) return first.ticket
  const approved = await waitForPerson(deviceId, first.waiting)
  if (approved.grantExpiresAt !== null && approved.grantExpiresAt * 1000 > Date.now() + SIGNATURE_MARGIN_MS) {
    return (await api.post<{ ticket: string }>(path, { guardRequest: approved.id })).ticket
  }
  const again = await signGrant({ scope: 'screen', deviceId })
  return (await api.post<{ ticket: string }>(path, { grant: again })).ticket
}

export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && 'PublicKeyCredential' in window
}

export async function registerPasskey(label: string): Promise<void> {
  const optionsJSON = await api.post<Parameters<typeof startRegistration>[0]['optionsJSON']>('/api/passkeys/register/options')
  const response = await startRegistration({ optionsJSON })
  await api.post('/api/passkeys/register', { label, response })
}

export async function signInWithPasskey(): Promise<void> {
  const optionsJSON = await api.post<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/passkeys/login/options')
  const response = await startAuthentication({ optionsJSON })
  await api.post('/api/passkeys/login', { response })
}

export async function signGrant(request: GrantRequest): Promise<SignedGrant> {
  const { options, grant } = await api.post<{ options: Parameters<typeof startAuthentication>[0]['optionsJSON']; grant: string }>('/api/grants/options', request)
  const response = await startAuthentication({ optionsJSON: options })
  return {
    grant,
    credentialId: response.id,
    authenticatorData: response.response.authenticatorData,
    clientDataJSON: response.response.clientDataJSON,
    signature: response.response.signature,
  }
}

export function passkeyErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'AbortError')) return fallback
  return error instanceof Error ? error.message : String(error)
}
