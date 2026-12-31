import { useCallback, useEffect, useRef, useState } from 'react'
import { type GuardKind, type GuardRequest, type GuardState, api, deviceSegment } from '../api.ts'
import { ago, firstName, when } from '../format.ts'
import { t } from '../i18n.ts'
import { GuardStopped, setGuardHost } from '../passkey.ts'
import { Modal } from './ui.tsx'

const POLL_MS = 2_000
const MIN_REASON = 3
const ANSWER_SECONDS = 240

type Flow =
  | { phase: 'ask'; deviceId: string; kind: GuardKind; state: GuardState; reason: string }
  | { phase: 'waiting'; deviceId: string; kind: GuardKind; state: GuardState; request: GuardRequest }
  | { phase: 'stopped'; deviceId: string; kind: GuardKind; state: GuardState; outcome: 'refused' | 'expired' }

type Settle = { resolve: (value: never) => void; reject: (error: Error) => void }

function countdown(seconds: number): string {
  const left = Math.max(0, Math.floor(seconds))
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
}

function useSeconds(running: boolean): number {
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now() / 1000), 1_000)
    return () => clearInterval(timer)
  }, [running])
  return now
}

export function GuardHost() {
  const [flow, setFlow] = useState<Flow | null>(null)
  const settle = useRef<Settle | null>(null)
  const known = useRef(new Map<string, GuardState>())
  const now = useSeconds(flow?.phase === 'waiting')

  const begin = useCallback(
    <T,>(next: Flow) =>
      new Promise<T>((resolve, reject) => {
        settle.current?.reject(new GuardStopped('cancelled'))
        settle.current = { resolve: resolve as (value: never) => void, reject }
        setFlow(next)
      }),
    [],
  )

  const finish = useCallback((outcome: { value: unknown } | { error: Error }) => {
    const current = settle.current
    settle.current = null
    setFlow(null)
    if (!current) return
    if ('value' in outcome) current.resolve(outcome.value as never)
    else current.reject(outcome.error)
  }, [])

  useEffect(() => {
    setGuardHost({
      ask: async (deviceId, kind, reason) => {
        const state = await api.get<GuardState>(`/api/devices/${deviceSegment(deviceId)}/guard`)
        if (!state.guard || (state.guard.yoursUntil !== null && state.online)) return null
        known.current.set(deviceId, state)
        return begin<string>({ phase: 'ask', deviceId, kind, state, reason: reason.slice(0, 200) })
      },
      wait: (deviceId, request) => {
        const state = known.current.get(deviceId) ?? { guard: null, online: false, name: '', person: null, installOnConfirm: false, guardRequired: false, system: null }
        return begin<GuardRequest>({ phase: 'waiting', deviceId, kind: request.kind, state, request })
      },
    })
    return () => {
      setGuardHost(null)
      settle.current?.reject(new GuardStopped('cancelled'))
      settle.current = null
    }
  }, [begin])

  useEffect(() => {
    if (flow?.phase !== 'waiting') return
    let stopped = false
    const path = `/api/devices/${deviceSegment(flow.deviceId)}/guard/requests/${flow.request.id}`
    const tick = async () => {
      try {
        const { request, ready } = await api.get<{ request: GuardRequest; ready: boolean }>(path)
        if (stopped) return
        if (ready) {
          finish({ value: request })
          return
        }
        if (request.status === 'refused' || request.status === 'expired') {
          setFlow({ phase: 'stopped', deviceId: flow.deviceId, kind: flow.kind, state: flow.state, outcome: request.status })
          return
        }
        if (request.status !== flow.request.status) setFlow({ ...flow, request })
      } catch {}
    }
    void tick()
    const timer = setInterval(() => void tick(), POLL_MS)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [flow, finish])

  const cancel = useCallback(() => finish({ error: new GuardStopped('cancelled') }), [finish])

  if (!flow) return null
  const g = t.guard
  const who = flow.state.person ? firstName(flow.state.person) : null
  const device = flow.state.name

  if (flow.phase === 'ask') {
    const guard = flow.state.guard
    const send = () => finish({ value: flow.reason.trim() })
    return (
      <Modal
        key="ask"
        label={g.askKind}
        tone="warn"
        title={g.askTitle(device)}
        lead={g.askLead(who, flow.state.system === 'windows')}
        onClose={cancel}
        footer={
          <>
            <button type="button" className="btn" onClick={cancel}>
              {t.common.cancel}
            </button>
            <button type="button" className="btn primary" disabled={flow.reason.trim().length < MIN_REASON} onClick={send}>
              {g.send}
            </button>
          </>
        }
      >
        <div className="field">
          <label htmlFor="guard-reason">{g.reasonLabel}</label>
          <textarea
            id="guard-reason"
            className="ta"
            maxLength={200}
            placeholder={g.reasonPlaceholder}
            value={flow.reason}
            onChange={(event) => setFlow({ ...flow, reason: event.target.value })}
          />
          <span className="hint">{g.reasonHint(g.kinds[flow.kind])}</span>
        </div>
        {guard && !guard.alive && <div className="err">{guard.lastSeenAt ? g.silentSince(ago(guard.lastSeenAt)) : g.neverSeen}</div>}
      </Modal>
    )
  }

  if (flow.phase === 'stopped') {
    const refused = flow.outcome === 'refused'
    return (
      <Modal
        key="stopped"
        label={g.askKind}
        tone={refused ? 'bad' : 'warn'}
        title={refused ? g.refusedTitle(who) : g.expiredTitle}
        lead={refused ? g.refusedLead : g.expiredLead}
        onClose={() => finish({ error: new GuardStopped(flow.outcome) })}
        footer={
          <button type="button" className="btn primary" onClick={() => finish({ error: new GuardStopped(flow.outcome) })}>
            {t.common.close}
          </button>
        }
      />
    )
  }

  const approved = flow.request.status === 'approved'
  return (
    <Modal
      key="waiting"
      label={g.waitingKind}
      tone="warn"
      title={approved ? g.approvedTitle(who) : g.waitingTitle}
      lead={approved ? g.approvedLead(device) : g.waitingLead(device)}
      onClose={cancel}
      footer={
        <>
          <span className="who-note">{approved ? '' : g.left(countdown(flow.request.createdAt + ANSWER_SECONDS - now))}</span>
          <button type="button" className="btn" onClick={cancel}>
            {g.stopWaiting}
          </button>
        </>
      }
    >
      <div className="guard-wait" aria-live="polite">
        <span className="spin" aria-hidden="true" />
        <p>{approved ? (flow.kind === 'screen' ? g.connectedScreen : g.connectedAction) : flow.kind === 'screen' ? g.nextScreen(who) : g.nextAction(who)}</p>
      </div>
      <p className="muted guard-reason">{g.sentReason(flow.request.reason, when(new Date(flow.request.createdAt * 1000).toISOString()))}</p>
    </Modal>
  )
}
