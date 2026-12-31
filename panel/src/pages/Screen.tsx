import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { type Device, type DeviceDetail, type Me, type Reading, api, deviceSegment, useApi } from '../api.ts'
import { ErrorBar } from '../components/ui.tsx'
import { firstName, systemName, when } from '../format.ts'
import { t } from '../i18n.ts'
import { type Quality, type ScreenState, useRemoteScreen } from '../remoteScreen.ts'
import { devicePath } from './Devices.tsx'
import { PageSkeleton } from '../components/states.tsx'

const QUALITIES: Quality[] = ['light', 'normal', 'sharp']

function elapsed(from: number, to: number): string {
  const seconds = Math.max(0, Math.floor((to - from) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function duration(seconds: number): string {
  return seconds < 60 ? `${seconds} s` : t.time.minutes(Math.round(seconds / 60))
}

function clockOf(ms: number): string {
  return when(new Date(ms).toISOString())
}

function useNow(running: boolean): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [running])
  return now
}

function useFitInside(view: RefObject<HTMLDivElement | null>, canvas: RefObject<HTMLCanvasElement | null>, width: number, height: number) {
  useLayoutEffect(() => {
    const box = view.current
    const target = canvas.current
    if (!box || !target || width <= 0 || height <= 0) return
    const fit = () => {
      const style = getComputedStyle(box)
      const room = {
        width: box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        height: box.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
      }
      const scale = Math.min(room.width / width, room.height / height)
      target.style.width = `${Math.floor(width * scale)}px`
      target.style.height = `${Math.floor(height * scale)}px`
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(box)
    return () => observer.disconnect()
  }, [view, canvas, width, height])
}

function KeyboardIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <rect x="3" y="6" width="18" height="12" rx="2" />
      <path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10" />
    </svg>
  )
}

function FullscreenIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    </svg>
  )
}

function StatePill({ state, who, now }: { state: ScreenState; who: string | null; now: number }) {
  if (state.phase === 'ended') {
    return (
      <span className="pill">
        <span className="d" />
        {t.screen.endedPill}
      </span>
    )
  }
  if (state.phase === 'live') {
    return (
      <span className="pill ok">
        <span className="d" />
        {t.screen.livePill(elapsed(state.sharedAt ?? state.startedAt, now))}
      </span>
    )
  }
  if (state.phase === 'waiting') {
    return (
      <span className="pill warn">
        <span className="d" />
        {t.screen.waitingPill(who, elapsed(state.startedAt, now))}
      </span>
    )
  }
  return (
    <span className="pill">
      <span className="d" />
      {t.screen.connecting}
    </span>
  )
}

function WaitingPc({ who }: { who: string | null }) {
  return (
    <div className="screen-wait">
      <span className="ring" />
      <b>{t.screen.waitingPc(who)}</b>
      <p>{t.screen.waitingPcHint(who)}</p>
      <div className="ask">
        <div className="kind">{t.screen.whatPcShows}</div>
        <div className="q">{t.screen.pcPrompt}</div>
        <div className="bts">
          <span>{t.screen.deny}</span>
          <span className="y">{t.screen.allow}</span>
        </div>
      </div>
    </div>
  )
}

function Emphasis({ parts }: { parts: string[] }) {
  return (
    <>
      {parts.map((part, index) => (index % 2 === 1 ? <b key={index}>{part}</b> : <span key={index}>{part}</span>))}
    </>
  )
}

function WaitingPhone({ who }: { who: string | null }) {
  return (
    <div className="screen-wait-phone">
      <div className="screen-wait left">
        <span className="ring" />
        <b>{t.screen.waitingPhone(who)}</b>
        <p>{t.screen.waitingPhoneHint(who)}</p>
        <ol>
          <li>
            <Emphasis parts={t.screen.phoneStepOne} />
          </li>
          <li>
            <Emphasis parts={t.screen.phoneStepTwo} />
          </li>
        </ol>
        <p>{t.screen.phoneSingleApp}</p>
      </div>
      <div className="phone-frame" aria-hidden="true">
        <div className="dim">
          <div className="dlg">
            <h4>{t.screen.phonePrompt}</h4>
            <div className="sel">
              <span>{t.screen.phoneEntireScreen}</span>
              <span>▾</span>
            </div>
            <p>{t.screen.phonePromptHint}</p>
            <div className="bts">
              <span>{t.screen.phoneCancel}</span>
              <span>{t.screen.phoneStart}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function Summary({
  state,
  device,
  who,
  viewer,
  onAgain,
}: {
  state: ScreenState
  device: Device
  who: string | null
  viewer: string
  onAgain: () => void
}) {
  const end = state.endedAt ?? Date.now()
  const shared = state.sharedAt === null ? null : Math.round((end - state.sharedAt) / 1000)
  return (
    <div className="screen-summary" role="status">
      <div className="h">
        <span className="kind">{t.screen.ended}</span>
        <h2>{t.screen.endTitle(state.end ?? 'failed', who, device.kind === 'phone')}</h2>
        {state.end === 'failed' && <p>{t.screen.failedHint}</p>}
      </div>
      <dl>
        <div>
          <dt>{t.screen.device}</dt>
          <dd>{device.name}</dd>
        </div>
        <div>
          <dt>{t.screen.viewer}</dt>
          <dd>{viewer}</dd>
        </div>
        <div>
          <dt>{t.screen.start}</dt>
          <dd>{clockOf(state.sharedAt ?? state.startedAt)}</dd>
        </div>
        <div>
          <dt>{t.screen.finish}</dt>
          <dd>
            {clockOf(end)} · {shared === null ? t.screen.noScreen : duration(shared)}
          </dd>
        </div>
        <div>
          <dt>{t.screen.log}</dt>
          <dd>
            <Link className="u" to={`/log?device=${encodeURIComponent(device.id)}`}>
              {t.screen.seeLog}
            </Link>
          </dd>
        </div>
      </dl>
      <div className="f">
        <Link className="btn" to={devicePath(device.id)}>
          {t.screen.back}
        </Link>
        <button type="button" className="btn primary" onClick={onAgain}>
          {t.screen.again}
        </button>
      </div>
    </div>
  )
}

function Unavailable({ device }: { device: Device }) {
  return (
    <div className="screen-summary" role="status">
      <div className="h">
        <h2>{device.recognized ? t.screen.offlineTitle(device.name) : t.device.unrecognizedTitle}</h2>
        <p>{device.recognized ? t.screen.offlineHint : t.screen.unrecognizedHint}</p>
      </div>
      <div className="f">
        <Link className="btn" to={devicePath(device.id)}>
          {t.screen.back}
        </Link>
      </div>
    </div>
  )
}

function Session({ device, readings, viewer }: { device: Device; readings: Record<string, Reading>; viewer: string }) {
  const phone = device.kind === 'phone'
  const who = device.person ? firstName(device.person.name) : null
  const screen = useRemoteScreen(device.id.replace(/^node\/+/, ''), { input: !phone })
  const { state } = screen
  const view = useRef<HTMLDivElement>(null)
  useFitInside(view, screen.canvas, state.width, state.height)
  const now = useNow(state.phase !== 'ended')
  const live = state.phase === 'live'
  const ended = state.phase === 'ended'
  const [accessStillOpen, setAccessStillOpen] = useState(false)

  const end = () => {
    screen.stop()
    if (!device.guarded) return
    setAccessStillOpen(false)
    api.post(`/api/devices/${deviceSegment(device.id)}/guard/end`).catch(() => setAccessStillOpen(true))
  }

  const fullscreen = () => {
    void view.current?.requestFullscreen?.().catch(() => {})
  }

  const foot = ended
    ? [t.screen.footEnded, null]
    : live
      ? [device.test ? t.screen.footLiveTest : phone ? t.screen.footLivePhone(who) : device.guarded ? t.screen.footLiveGuard(who, device.kind === 'pc') : t.screen.footLivePc(who), t.screen.footLogged]
      : state.phase === 'waiting'
        ? [phone ? t.screen.footWaitingPhone(who) : t.screen.footWaitingPc(who), t.screen.footRequested]
        : [null, t.screen.footRequested]

  return (
    <>
      <div className="ph screen-ph">
        <div>
          <h1>{t.screen.title(device.name)}</h1>
          <p>{[device.person?.name, systemName(device, readings)].filter(Boolean).join(' · ')}</p>
        </div>
        <div className="actions">
          <StatePill state={state} who={who} now={now} />
        </div>
      </div>

      {!ended && (
        <div className="screen-bar" role="toolbar" aria-label={t.screen.title(device.name)}>
          {phone ? (
            <span className="tag">{t.screen.viewOnly}</span>
          ) : (
            <>
              {device.kind === 'pc' && (
                <button type="button" className="btn sm" disabled={!live} onClick={screen.ctrlAltDel}>
                  {t.screen.ctrlAltDel}
                </button>
              )}
              <button
                type="button"
                className={`btn sm${screen.keyboard ? ' on' : ''}`}
                aria-pressed={screen.keyboard}
                disabled={!live}
                onClick={() => screen.setKeyboard(!screen.keyboard)}
              >
                <KeyboardIcon />
                {screen.keyboard ? t.screen.keyboardOn : t.screen.keyboardOff}
              </button>
            </>
          )}
          <button type="button" className="btn sm" disabled={!live} onClick={fullscreen}>
            <FullscreenIcon />
            {t.screen.fullscreen}
          </button>
          <span className="sep" />
          <span className="lbl">{t.screen.quality}</span>
          <div className={`seg${live ? '' : ' off'}`} role="group" aria-label={t.screen.quality}>
            {QUALITIES.map((level) => (
              <button
                key={level}
                type="button"
                className={screen.quality === level ? 'on' : ''}
                aria-pressed={screen.quality === level}
                disabled={!live}
                onClick={() => screen.setQuality(level)}
              >
                {t.screen.qualities[level]}
              </button>
            ))}
          </div>
          <span className="grow" />
          {live && state.latency !== null && state.latency >= 0 && <span className="lbl">{t.screen.latency(state.latency)}</span>}
          <button type="button" className="btn sm danger" onClick={end}>
            {live ? t.screen.end : t.screen.cancel}
          </button>
        </div>
      )}

      <ErrorBar message={ended && accessStillOpen ? t.screen.accessStillOpen : null} />

      <div className={`screen-view${ended ? ' alone' : ''}`} ref={view}>
        <canvas ref={screen.canvas} className={live ? 'live' : ''} tabIndex={-1} onContextMenu={(event) => event.preventDefault()} />
        {state.phase === 'connecting' && (
          <div className="screen-wait">
            <span className="ring" />
            <p>{t.screen.opening(device.name)}</p>
          </div>
        )}
        {state.phase === 'waiting' && (phone ? <WaitingPhone who={who} /> : <WaitingPc who={who} />)}
        {ended && <Summary state={state} device={device} who={who} viewer={viewer} onAgain={screen.retry} />}
      </div>

      <div className="screen-foot">
        {foot[0] && <span>{foot[0]}</span>}
        {foot[1] && <span className="r">{foot[1]}</span>}
      </div>
    </>
  )
}

export function Screen() {
  const { id = '' } = useParams()
  const { data, error } = useApi<DeviceDetail>(`/api/devices/${deviceSegment(id)}`)
  const me = useApi<Me>('/api/me')
  const device = data?.device

  return (
    <div className="page-screen">
      <div className="crumb">
        <Link to="/devices">{t.nav.devices}</Link> / {device ? <Link to={devicePath(device.id)}>{device.name}</Link> : '…'} / {t.screen.crumb}
      </div>
      <ErrorBar message={error && t.common.failed(error)} />
      {!device ? (
        !error && <PageSkeleton />
      ) : (device.online || (device.guarded && data.guard?.alive)) && device.recognized ? (
        <Session device={device} readings={data.readings} viewer={me.data?.name ?? t.audit.someone} />
      ) : (
        <div className="screen-view alone">
          <Unavailable device={device} />
        </div>
      )}
    </div>
  )
}
