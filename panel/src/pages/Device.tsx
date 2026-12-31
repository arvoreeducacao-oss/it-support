import { type ReactNode, useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { type Device as DeviceData, type DeviceDetail, type GuardSummary, type Job, type Reading, api, deviceSegment, useApi } from '../api.ts'
import {
  ApproveModal,
  AskModal,
  AssignModal,
  ConfirmDeviceModal,
  ForgetGuardModal,
  NoticeModal,
  PhoneActionModal,
  type PhoneActionKey,
  rejectApproval,
} from '../components/modals.tsx'
import { AlertIcon, Avatar, CheckIcon, DevicePill, ErrorBar, GuardMissingPill } from '../components/ui.tsx'
import { aiRunsCommands } from '../config.ts'
import { ago, auditSentence, connection, firstName, shortDate, systemName, when } from '../format.ts'
import { t } from '../i18n.ts'
import { GuardStopped, devicePost } from '../passkey.ts'
import { devicePath } from './Devices.tsx'
import { PageSkeleton } from '../components/states.tsx'

type Dialog =
  | { type: 'notice' }
  | { type: 'ask' }
  | { type: 'assign' }
  | { type: 'confirm' }
  | { type: 'phone'; action: PhoneActionKey }
  | { type: 'approve' }
  | { type: 'forgetGuard' }

function useJob(initial: Job | null, onFinished: () => void) {
  const [job, setJob] = useState<Job | null>(initial)
  useEffect(() => {
    if (initial && initial.id !== job?.id) setJob(initial)
  }, [initial, job?.id])
  useEffect(() => {
    if (!job || job.status === 'done' || job.status === 'failed') return
    const timer = setInterval(async () => {
      try {
        const next = await api.get<Job>(`/api/jobs/${job.id}`)
        setJob(next)
        if (next.status === 'done' || next.status === 'failed') onFinished()
      } catch {}
    }, 1_500)
    return () => clearInterval(timer)
  }, [job, onFinished])
  return [job, setJob] as const
}

function Stage({ device, reachable, onWatch }: { device: DeviceData; reachable: boolean; onWatch: () => void }) {
  const who = device.person ? firstName(device.person.name) : t.device.thePerson
  const screen = (
    <div className="scr">
      <span className="ring">
        <CheckIcon />
      </span>
      <b>{device.online ? t.state[device.state] : device.guarded && reachable ? t.device.guard.closed : t.device.offline}</b>
      <span>
        {device.person?.name ?? t.common.nobody}
        <br />
        {device.kind === 'phone' && device.managed ? t.device.managed : connection(device)}
      </span>
    </div>
  )
  return (
    <div className="stage">
      {device.kind === 'phone' ? (
        <div className="phone">{screen}</div>
      ) : (
        <div className="laptop">
          <div className="lid">{screen}</div>
          <div className="base" />
        </div>
      )}
      <button type="button" className="btn sm" disabled={!reachable || !device.recognized} onClick={onWatch}>
        {t.device.watch}
      </button>
      <span className="cap">
        {device.guarded ? t.device.guard.watchCap(who) : device.test ? t.device.watchCapTest : device.kind === 'phone' ? t.device.watchCapPhone(who) : device.kind === 'linux' ? t.device.watchCapLinux(who) : t.device.watchCapPc(who)}
      </span>
      {device.kind === 'mac' && <span className="cap">{t.device.watchCapMac(who)}</span>}
    </div>
  )
}

function Facts({ device, readings, item }: { device: DeviceData; readings: Record<string, Reading>; item: DeviceDetail['item'] }) {
  const f = t.device.facts
  const value = (reading: Reading | undefined, key: string) => reading?.value[key]
  const rows: [string, ReactNode][] = []
  if (device.kind === 'phone') {
    const battery = readings.battery
    rows.push([f.battery, battery ? f.batteryValue(Number(value(battery, 'percent')), value(battery, 'status') === 'charging') : f.notRead])
    const storage = readings.storage
    const total = Number(value(storage, 'totalGB'))
    const free = Number(value(storage, 'freeGB'))
    rows.push([f.storage, storage && total > 0 ? f.storageValue(Math.round((total - free) * 10) / 10, total) : f.notRead])
    const network = value(readings.network, 'activeNetwork')
    rows.push([f.network, Array.isArray(network) ? network.join(', ') || '—' : network ? String(network) : f.notRead])
    rows.push([f.owner, device.managed === null ? f.notRead : device.managed ? f.ownerCompany : f.ownerPerson])
  } else if (device.kind === 'pc') {
    const facts = readings.facts
    rows.push([f.model, device.model ?? f.notRead])
    rows.push([f.disk, device.health ? f.diskValue(device.health.percent) : f.notRead])
    rows.push([f.memory, facts ? f.memoryValue(Number(value(facts, 'memoryFreeGB')), Number(value(facts, 'memoryTotalGB'))) : f.notRead])
    rows.push([f.uptime, facts ? f.uptimeValue(Number(value(facts, 'uptimeHours'))) : f.notRead])
  }
  if (item) rows.push([f.inventory, <Link to={`/inventory/${item.id}`}>{item.tag ? f.inventoryTag(item.tag) : f.inventoryOpen}</Link>])
  rows.push([f.enrolled, device.enrolledAt ? f.enrolledBy(shortDate(device.enrolledAt), firstName(device.enrolledByName ?? '')) : t.common.dash])
  return (
    <section className="card">
      <dl className="facts">
        {rows.map(([label, text]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function ActionRow({ title, hint, gate, button, onClick, disabled, danger }: {
  title: string
  hint: string
  gate: 'read' | 'notice' | 'approval' | 'ai'
  button: string
  onClick: () => void
  disabled?: boolean
  danger?: boolean
}) {
  return (
    <div className="act">
      <div className="body">
        <b>{title}</b>
        <span>{hint}</span>
      </div>
      <span className={`gate${gate === 'read' || gate === 'notice' ? ' read' : ''}`}>
        {gate === 'read' ? t.device.gateRead : gate === 'notice' ? t.device.gateNotice : gate === 'ai' ? t.device.gateAi : t.device.gateApproval}
      </span>
      <button type="button" className={`btn sm${danger ? ' danger' : ''}`} disabled={disabled} onClick={onClick}>
        {button}
      </button>
    </div>
  )
}

function withInlineCode(text: string) {
  return text.split(/`([^`\n]+)`/).map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part))
}

function JobCard({ job, onApprove, onReject }: { job: Job; onApprove: () => void; onReject: () => void }) {
  const label = t.device.job[job.kind]
  return (
    <section className="card job" aria-live="polite">
      <div className="card-h">
        <h2>{label}</h2>
        <span className="c">{t.device.job[job.status]}</span>
      </div>
      {job.approval && (
        <div className="approval">
          <span className="kind hot">{t.device.job.approvalKind(job.approval.deviceName)}</span>
          <b>{job.approval.reason}</b>
          <div className="cmd">{job.approval.command}</div>
          <div className="row">
            <button type="button" className="btn sm" onClick={onReject}>
              {t.overview.reject}
            </button>
            <button type="button" className="btn sm primary" onClick={onApprove}>
              {t.overview.approve}
            </button>
          </div>
        </div>
      )}
      {job.steps.length > 0 && (
        <div className="steps-list">
          {job.steps.map((step, index) => (
            <details key={`${step.key}-${index}`} className="step">
              <summary>
                <span className={`dotl ${step.status}`} />
                {t.steps(step.key, step.title)}
              </summary>
              {step.output && <div className="cmd">{step.output}</div>}
            </details>
          ))}
        </div>
      )}
      {job.error && <div className="answer">{job.error === 'not managed by the company' ? t.device.job.notManaged : t.common.failed(job.error)}</div>}
      {job.answer && <div className="answer">{withInlineCode(job.answer)}</div>}
    </section>
  )
}

function GuardCard({ device, guard, busy, onInstall, onForget }: { device: DeviceData; guard: GuardSummary | null; busy: boolean; onInstall: () => void; onForget: () => void }) {
  const g = t.device.guard
  const who = device.person ? firstName(device.person.name) : t.device.thePerson
  const [line, hint] = !guard
    ? [g.none, g.noneHint(who)]
    : device.guardOutside && guard.alive
      ? [g.outside, g.outsideHint(who)]
      : guard.lostAt !== null
      ? [g.lost(when(guard.lostAt)), g.lostHint(guard.lostReason)]
      : guard.yoursUntil !== null
      ? [g.open(when(new Date(guard.yoursUntil * 1000).toISOString())), g.openHint]
      : guard.openUntil !== null
        ? [g.openToOther(when(new Date(guard.openUntil * 1000).toISOString())), g.openToOtherHint(who)]
        : guard.alive
        ? [g.active, g.activeHint(who)]
        : [g.silent, g.silentHint(guard.lastSeenAt ? ago(guard.lastSeenAt) : null)]
  const reachable = guard ? guard.alive || device.online : device.online
  return (
    <section className="card guard-card">
      <div className="card-h">
        <h2>{g.title}</h2>
        {guard?.version && <span className="c">{g.version(guard.version)}</span>}
        {device.guardMissing && (
          <span className="r">
            <GuardMissingPill />
          </span>
        )}
      </div>
      <div className="act">
        <div className="body">
          <b>{line}</b>
          <span>{hint}</span>
        </div>
        {(device.kind === 'mac' || device.kind === 'pc') && (
          <button type="button" className={`btn sm${guard && !device.guardOutside ? '' : ' primary'}`} disabled={!reachable || !device.recognized || busy} onClick={onInstall}>
            {guard ? g.reinstall : g.install}
          </button>
        )}
      </div>
      {guard && (
        <div className="act">
          <div className="body">
            <b>{g.forget}</b>
            <span>{g.forgetHint}</span>
          </div>
          <button type="button" className="btn sm danger" disabled={busy} onClick={onForget}>
            {g.forgetButton}
          </button>
        </div>
      )}
    </section>
  )
}

export function Device() {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const path = `/api/devices/${deviceSegment(id)}`
  const { data, error, reload } = useApi<DeviceDetail>(path, 5_000)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [job, setJob] = useJob(data?.job ?? null, reload)

  if (!data) {
    return (
      <div className="page-device">
        <ErrorBar message={error && t.common.failed(error)} />
        {!error && <PageSkeleton />}
      </div>
    )
  }

  const { device, readings, history, guard } = data
  const busy = job?.status === 'running' || job?.status === 'waiting'
  const reachable = device.online || (device.guarded && (guard?.alive ?? false))
  const offline = !reachable || !device.recognized
  const phone = device.kind === 'phone'
  const windows = device.kind === 'pc'
  const managedOnly = phone && device.managed === false

  const start = async (work: () => Promise<Job>) => {
    setActionError(null)
    try {
      setJob(await work())
    } catch (problem) {
      if (!(problem instanceof GuardStopped)) setActionError(t.common.failed(problem instanceof Error ? problem.message : String(problem)))
    }
  }

  const watch = () => navigate(`${devicePath(device.id)}/screen`)

  const title = device.person ? t.device.of(device.name, device.person.name) : device.name
  const subtitle = [
    systemName(device, readings),
    phone && device.managed !== null ? (device.managed ? t.device.managed : t.device.app) : null,
    device.test ? t.devices.test : null,
    !device.online || !device.recognized ? connection(device) : t.time.onlineNow,
  ]
    .filter(Boolean)
    .join(' · ')
  const bad = device.health?.level === 'bad'

  return (
    <div className="page-device">
      <div className="crumb">
        <Link to="/devices">{t.nav.devices}</Link> / {device.name}
      </div>
      <div className="ph">
        <div>
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </div>
        <div className="actions">
          <DevicePill device={device} tall />
          {device.guardMissing && <GuardMissingPill tall />}
          {device.recognized ? (
            <button type="button" className="btn" onClick={() => setDialog({ type: 'assign' })}>
              {device.person ? t.device.changePerson : t.device.givePerson}
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={() => setDialog({ type: 'confirm' })}>
              {t.device.confirm}
            </button>
          )}
        </div>
      </div>

      <ErrorBar message={actionError ?? (error && t.common.failed(error))} />

      <div className="wrap">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Stage device={device} reachable={reachable} onWatch={watch} />
          <Facts device={device} readings={readings} item={data.item} />
        </div>

        <div>
          {!device.recognized && (
            <div className="alert">
              <AlertIcon />
              <div className="x">
                <b>{t.device.unrecognizedTitle}</b> {data.arrival?.personName ? t.device.arrivedAlert(data.arrival.personName) : t.device.unrecognizedAlert}
              </div>
              <button type="button" className="btn sm" onClick={() => setDialog({ type: 'confirm' })}>
                {t.device.confirm}
              </button>
            </div>
          )}

          {bad && device.health && (
            <div className="alert">
              <AlertIcon />
              <div className="x">
                <b>{device.health.metric === 'disk' ? t.device.diskAlertTitle : t.device.batteryAlertTitle}</b>{' '}
                {device.health.metric === 'disk' ? t.device.diskAlert(device.health.percent) : t.device.batteryAlert(device.health.percent)}
              </div>
            </div>
          )}

          <section className="card">
            <div className="card-h">
              <h2>{t.device.actions}</h2>
              {!device.recognized ? <span className="c">{t.device.needsConfirm}</span> : offline && <span className="c">{t.device.offlineHint}</span>}
            </div>
            {(phone || windows) && (
              <ActionRow
                title={t.device.diagnose.title}
                hint={phone ? t.device.diagnose.hintPhone : t.device.diagnose.hintPc}
                gate="read"
                button={t.device.diagnose.button}
                disabled={offline || busy}
                onClick={() => start(() => devicePost<Job>(device.id, 'diagnose', 'diagnose', {}, t.guard.reasons.diagnose))}
              />
            )}
            <ActionRow
              title={t.device.notice.title}
              hint={t.device.notice.hint}
              gate="notice"
              button={t.device.notice.button}
              disabled={offline}
              onClick={() => setDialog({ type: 'notice' })}
            />
            {phone ? (
              <>
                <ActionRow
                  title={t.device.lock.title}
                  hint={managedOnly ? t.device.needsManaged : t.device.lock.hint}
                  gate="approval"
                  button={t.device.lock.button}
                  disabled={offline || busy || managedOnly}
                  onClick={() => setDialog({ type: 'phone', action: 'lock' })}
                />
                <ActionRow
                  title={t.device.reboot.title}
                  hint={managedOnly ? t.device.needsManaged : t.device.reboot.hint}
                  gate="approval"
                  button={t.device.reboot.button}
                  disabled={offline || busy || managedOnly}
                  onClick={() => setDialog({ type: 'phone', action: 'reboot' })}
                />
                <ActionRow
                  title={t.device.clear.title}
                  hint={managedOnly ? t.device.needsManaged : t.device.clear.hint}
                  gate="approval"
                  button={t.device.clear.button}
                  disabled={offline || busy || managedOnly}
                  onClick={() => setDialog({ type: 'phone', action: 'clear_app_data' })}
                />
                <ActionRow
                  title={t.device.settings.title}
                  hint={t.device.settings.hint}
                  gate="approval"
                  button={t.device.settings.button}
                  disabled={offline || busy}
                  onClick={() => setDialog({ type: 'phone', action: 'open_app_settings' })}
                />
              </>
            ) : !windows ? null : (
              <ActionRow
                title={t.device.ask.title}
                hint={aiRunsCommands ? t.device.ask.hint : t.device.askHintWithApproval}
                gate={aiRunsCommands ? 'ai' : 'approval'}
                button={t.device.ask.button}
                disabled={offline || busy}
                onClick={() => setDialog({ type: 'ask' })}
              />
            )}
          </section>

          {(device.kind === 'mac' || device.kind === 'pc' || device.kind === 'linux' || guard) && (
            <GuardCard
              device={device}
              guard={guard}
              busy={busy}
              onInstall={() => start(() => devicePost<Job>(device.id, 'guard/install', 'guard install', {}, t.guard.reasons.install))}
              onForget={() => setDialog({ type: 'forgetGuard' })}
            />
          )}

          {job && (
            <JobCard
              job={job}
              onApprove={() => setDialog({ type: 'approve' })}
              onReject={async () => {
                if (job.approval) await rejectApproval(job.approval.id).catch(() => undefined)
              }}
            />
          )}

          <div className="two">
            <section className="card">
              <div className="card-h">
                <h2>{t.device.person}</h2>
                {device.person && (
                  <Link className="r muted" to="/people" style={{ fontSize: 12 }}>
                    {t.device.seePerson}
                  </Link>
                )}
              </div>
              {device.person ? (
                <div className="who" style={{ padding: '14px 18px' }}>
                  <Avatar name={device.person.name} large />
                  <div>
                    <b>{device.person.name}</b>
                    <span>{device.person.area ?? ''}</span>
                  </div>
                </div>
              ) : (
                <p className="muted" style={{ padding: '14px 18px', margin: 0, fontSize: 13 }}>
                  {t.device.noPerson}
                </p>
              )}
            </section>
            <section className="card hist">
              <div className="card-h">
                <h2>{t.device.history}</h2>
                <Link className="r muted" to={`/log?device=${encodeURIComponent(device.id)}`} style={{ fontSize: 12 }}>
                  {t.device.all}
                </Link>
              </div>
              {history.length === 0 && (
                <p className="muted" style={{ padding: '14px 18px', margin: 0, fontSize: 13 }}>
                  {t.device.noHistory}
                </p>
              )}
              {history.map((event) => (
                <div className="ev" key={event.id}>
                  <span className="w">{when(event.at)}</span>
                  <span className="x">{auditSentence(event)}</span>
                </div>
              ))}
            </section>
          </div>
        </div>
      </div>

      {dialog?.type === 'notice' && <NoticeModal device={device} onClose={() => setDialog(null)} onSent={reload} />}
      {dialog?.type === 'ask' && <AskModal device={device} onClose={() => setDialog(null)} onStarted={setJob} />}
      {dialog?.type === 'assign' && <AssignModal device={device} onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog?.type === 'forgetGuard' && <ForgetGuardModal device={device} onClose={() => setDialog(null)} onDone={reload} />}
      {dialog?.type === 'confirm' && <ConfirmDeviceModal device={device} arrival={data.arrival} onClose={() => setDialog(null)} onSaved={reload} />}
      {dialog?.type === 'phone' && <PhoneActionModal device={device} action={dialog.action} onClose={() => setDialog(null)} onStarted={setJob} />}
      {dialog?.type === 'approve' && job?.approval && (
        <ApproveModal
          approvalId={job.approval.id}
          deviceName={job.approval.deviceName}
          command={job.approval.command}
          reason={job.approval.reason}
          onClose={() => setDialog(null)}
          onDone={reload}
        />
      )}
    </div>
  )
}
