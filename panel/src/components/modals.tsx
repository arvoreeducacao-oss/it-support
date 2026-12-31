import { type FormEvent, useState } from 'react'
import { Link } from 'react-router'
import { type Device, type DeviceDetail, type GuardState, type Job, type Me, type Person, api, deviceSegment, useApi } from '../api.ts'
import { aiRunsCommands } from '../config.ts'
import { t } from '../i18n.ts'
import { GuardStopped, assignDevice, confirmDevice, devicePost, forgetGuard, updatePerson } from '../passkey.ts'
import { Modal } from './ui.tsx'

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function useSubmit() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (problem) {
      if (!(problem instanceof GuardStopped)) setError(t.common.failed(failure(problem)))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

export function WhoNote() {
  const me = useApi<Me>('/api/me')
  return <span className="who-note">{me.data ? t.common.recordedAs(me.data.name) : ''}</span>
}

export function NoticeModal({ device, onClose, onSent }: { device: Device; onClose: () => void; onSent: () => void }) {
  const [title, setTitle] = useState(t.modals.noticeDefaultTitle)
  const [message, setMessage] = useState(t.modals.noticeDefaultMessage)
  const { busy, error, run } = useSubmit()
  const submit = () =>
    run(async () => {
      await devicePost(device.id, 'notice', `notice: ${title}`, { title, message }, message)
      onSent()
      onClose()
    })
  return (
    <Modal
      label={t.modals.noticeKind}
      title={t.modals.noticeTitle(device.name)}
      lead={t.modals.noticeLead}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || !message.trim()} onClick={submit}>
            {t.modals.noticeSend}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="notice-title">{t.modals.noticeTitleLabel}</label>
        <input id="notice-title" className="input" maxLength={60} value={title} onChange={(event) => setTitle(event.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="notice-message">{t.modals.noticeMessageLabel}</label>
        <textarea id="notice-message" className="ta" maxLength={300} value={message} onChange={(event) => setMessage(event.target.value)} />
      </div>
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export type PhoneActionKey = 'lock' | 'reboot' | 'clear_app_data' | 'open_app_settings'

const ACTION_COPY: Record<PhoneActionKey, { title: (name: string) => string; lead: string; confirm: string; danger: boolean }> = {
  lock: { title: t.modals.lockTitle, lead: t.modals.lockLead, confirm: t.modals.confirmLock, danger: false },
  reboot: { title: t.modals.rebootTitle, lead: t.modals.rebootLead, confirm: t.modals.confirmReboot, danger: false },
  clear_app_data: { title: t.modals.clearTitle, lead: t.modals.clearLead, confirm: t.modals.confirmClear, danger: true },
  open_app_settings: { title: t.modals.settingsTitle, lead: t.modals.settingsLead, confirm: t.modals.confirmSettings, danger: false },
}

type AppEntry = { package: string; name: string }

export function parseApps(output: string): AppEntry[] {
  return output
    .split('\n')
    .slice(1)
    .map((line) => line.split(' | '))
    .filter((columns) => columns.length >= 2 && /^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(columns[1].trim()))
    .map((columns) => ({ name: columns[0].trim(), package: columns[1].trim() }))
}

export function PhoneActionModal({
  device,
  action,
  onClose,
  onStarted,
}: {
  device: Device
  action: PhoneActionKey
  onClose: () => void
  onStarted: (job: Job) => void
}) {
  const copy = ACTION_COPY[action]
  const needsApp = action === 'clear_app_data' || action === 'open_app_settings'
  const [filter, setFilter] = useState('')
  const [app, setApp] = useState('')
  const [apps, setApps] = useState<AppEntry[] | null>(null)
  const search = useSubmit()
  const { busy, error, run } = useSubmit()

  const findApps = (event: FormEvent) => {
    event.preventDefault()
    void search.run(async () => {
      const { output } = await devicePost<{ output: string }>(device.id, 'apps', 'phone: list apps', { filter: filter.trim() || undefined })
      setApps(parseApps(output))
    })
  }

  const confirm = () =>
    run(async () => {
      const job = await devicePost<Job>(device.id, 'actions', `phone: ${action}`, {
        action,
        app: needsApp ? app.trim() : undefined,
        confirmed: true,
      })
      onStarted(job)
      onClose()
    })

  return (
    <Modal
      label={t.modals.confirmKind}
      tone={copy.danger ? 'bad' : 'warn'}
      title={copy.title(device.name)}
      lead={copy.lead}
      onClose={onClose}
      footer={
        <>
          <WhoNote />
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className={`btn ${copy.danger ? 'danger' : 'primary'}`} disabled={busy || (needsApp && !app.trim())} onClick={confirm}>
            {copy.confirm}
          </button>
        </>
      }
    >
      {needsApp && (
        <>
          <form className="field" onSubmit={findApps}>
            <label htmlFor="app-search">{t.modals.appSearch}</label>
            <div className="row">
              <input id="app-search" className="input" maxLength={40} value={filter} onChange={(event) => setFilter(event.target.value)} />
              <button type="submit" className="btn" disabled={search.busy}>
                {t.modals.appSearchButton}
              </button>
            </div>
            <span className="hint">{t.modals.appSearchHint}</span>
          </form>
          {search.error && <div className="err">{search.error}</div>}
          {apps && apps.length > 0 && (
            <div className="field">
              <select className="input" size={Math.min(6, apps.length)} value={app} onChange={(event) => setApp(event.target.value)} aria-label={t.modals.appPackage}>
                {apps.map((entry) => (
                  <option key={entry.package} value={entry.package}>
                    {entry.name ? `${entry.name} · ${entry.package}` : entry.package}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="app-package">{t.modals.appPackage}</label>
            <input id="app-package" className="input mono" value={app} onChange={(event) => setApp(event.target.value)} placeholder="com.whatsapp" />
            <span className="hint">{t.modals.appPackageHint}</span>
          </div>
        </>
      )}
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function AskModal({ device, onClose, onStarted }: { device: Device; onClose: () => void; onStarted: (job: Job) => void }) {
  const [problem, setProblem] = useState('')
  const { busy, error, run } = useSubmit()
  const submit = () =>
    run(async () => {
      onStarted(await devicePost<Job>(device.id, 'ask', `ask: ${problem.slice(0, 280)}`, { problem }, problem))
      onClose()
    })
  return (
    <Modal
      label={t.modals.askKind}
      title={t.modals.askTitle(device.name)}
      lead={aiRunsCommands ? t.modals.askLead : t.modals.askLeadWithApproval}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || problem.trim().length < 3} onClick={submit}>
            {t.modals.askSend}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="ask-problem">{t.modals.askLabel}</label>
        <textarea id="ask-problem" className="ta" maxLength={2000} placeholder={t.modals.askPlaceholder} value={problem} onChange={(event) => setProblem(event.target.value)} />
      </div>
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function ForgetGuardModal({ device, onClose, onDone }: { device: Device; onClose: () => void; onDone: () => void }) {
  const { busy, error, run } = useSubmit()
  const forget = () =>
    run(async () => {
      await forgetGuard(device.id)
      onDone()
      onClose()
    })
  return (
    <Modal
      label={t.modals.forgetGuardKind}
      tone="bad"
      title={t.modals.forgetGuardTitle(device.name)}
      lead={t.modals.forgetGuardLead}
      onClose={onClose}
      footer={
        <>
          <WhoNote />
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn danger" disabled={busy} onClick={forget}>
            {t.modals.forgetGuardConfirm}
          </button>
        </>
      }
    >
      <p style={{ margin: 0, fontSize: 13.5 }}>{t.modals.forgetGuardStill}</p>
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function ApproveModal({
  approvalId,
  deviceName,
  command,
  reason,
  onClose,
  onDone,
}: {
  approvalId: string
  deviceName: string
  command: string
  reason: string
  onClose: () => void
  onDone: () => void
}) {
  const { busy, error, run } = useSubmit()
  const approve = () =>
    run(async () => {
      await api.post(`/api/approvals/${approvalId}`, { approve: true })
      onDone()
      onClose()
    })
  return (
    <Modal
      label={t.modals.approveKind}
      tone="hot"
      title={t.modals.approveTitle(deviceName)}
      lead={t.modals.approveLead}
      onClose={onClose}
      footer={
        <>
          <WhoNote />
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={approve}>
            {t.modals.approveConfirm}
          </button>
        </>
      }
    >
      <p style={{ margin: 0, fontSize: 13.5 }}>{reason}</p>
      <div className="cmd">{command}</div>
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export async function rejectApproval(approvalId: string): Promise<void> {
  await api.post(`/api/approvals/${approvalId}`, { approve: false })
}

export function AssignModal({ device, onClose, onSaved }: { device: Device; onClose: () => void; onSaved: () => void }) {
  const people = useApi<Person[]>('/api/people')
  const [personId, setPersonId] = useState<string>(device.person ? String(device.person.id) : '')
  const { busy, error, run } = useSubmit()
  const save = () =>
    run(async () => {
      await assignDevice(device.id, personId ? Number(personId) : null)
      onSaved()
      onClose()
    })
  return (
    <Modal
      label={t.modals.assignKind}
      title={t.modals.assignTitle(device.name)}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={save}>
            {t.modals.assignSave}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="assign-person">{t.modals.assignLabel}</label>
        <select id="assign-person" className="input" value={personId} onChange={(event) => setPersonId(event.target.value)}>
          <option value="">{t.modals.assignStock}</option>
          {(people.data ?? []).map((person) => (
            <option key={person.id} value={person.id}>
              {person.area ? `${person.name} · ${person.area}` : person.name}
            </option>
          ))}
        </select>
      </div>
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

const GUARD_STATE_REFRESH_MS = 3_000

export function useGuardOnConfirm(device: Device): { ready: boolean; install: boolean; blocked: string | null } {
  const computer = device.kind === 'mac' || device.kind === 'pc' || device.kind === 'linux'
  const state = useApi<GuardState>(computer ? `/api/devices/${deviceSegment(device.id)}/guard` : null, GUARD_STATE_REFRESH_MS)
  const data = state.data
  const blocked = data?.guardRequired && !data.installOnConfirm ? t.modals.confirmGuardBlocked(data.online) : null
  return { ready: !computer || data !== undefined || state.error !== null, install: data?.installOnConfirm ?? false, blocked }
}

export function ConfirmDeviceModal({
  device,
  arrival,
  onClose,
  onSaved,
}: {
  device: Device
  arrival: DeviceDetail['arrival']
  onClose: () => void
  onSaved: () => void
}) {
  const people = useApi<Person[]>('/api/people')
  const guard = useGuardOnConfirm(device)
  const [personId, setPersonId] = useState(arrival?.personId ? String(arrival.personId) : '')
  const [name, setName] = useState(arrival?.displayName ?? device.name)
  const { busy, error, run } = useSubmit()
  const save = () =>
    run(async () => {
      await confirmDevice(`/api/devices/${deviceSegment(device.id)}/confirm`, device.id, guard.install, { personId: personId ? Number(personId) : null, name: name.trim() })
      onSaved()
      onClose()
    })
  return (
    <Modal
      label={t.modals.unrecognizedKind}
      tone="bad"
      title={t.modals.confirmTitle(device.name)}
      lead={arrival?.personName ? `${t.modals.confirmLead} ${t.modals.confirmFromEnrollment(arrival.personName)}` : t.modals.confirmLead}
      onClose={onClose}
      footer={
        <>
          <WhoNote />
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || !guard.ready || guard.blocked !== null} onClick={save}>
            {t.modals.confirmSave}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="confirm-person">{t.modals.assignLabel}</label>
        <select id="confirm-person" className="input" value={personId} onChange={(event) => setPersonId(event.target.value)}>
          <option value="">{t.modals.assignStock}</option>
          {(people.data ?? []).map((person) => (
            <option key={person.id} value={person.id}>
              {person.area ? `${person.name} · ${person.area}` : person.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="confirm-name">{t.modals.confirmName}</label>
        <input id="confirm-name" className="input mono" maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
      </div>
      {guard.install && <p className="guard-note">{t.modals.confirmGuard(device.kind)}</p>}
      {guard.blocked && <p className="guard-note">{guard.blocked}</p>}
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function GiveDeviceModal({ person, onClose, onSaved }: { person: Person; onClose: () => void; onSaved: () => void }) {
  const devices = useApi<Device[]>('/api/devices')
  const stock = (devices.data ?? []).filter((device) => !device.person && device.recognized)
  const [deviceId, setDeviceId] = useState('')
  const { busy, error, run } = useSubmit()
  const save = () =>
    run(async () => {
      await assignDevice(deviceId, person.id)
      onSaved()
      onClose()
    })
  return (
    <Modal
      label={t.modals.assignKind}
      title={t.modals.giveTitle(person.name)}
      lead={t.modals.giveLead}
      onClose={onClose}
      footer={
        <>
          <Link className="btn ghost" to={`/devices/new?person=${person.id}`} style={{ marginRight: 'auto' }}>
            {t.modals.giveNew}
          </Link>
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || !deviceId} onClick={save}>
            {t.modals.giveSave}
          </button>
        </>
      }
    >
      {devices.data && stock.length === 0 ? (
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          {t.modals.giveNone}
        </p>
      ) : (
        <div className="field">
          <label htmlFor="give-device">{t.modals.giveDevice}</label>
          <select id="give-device" className="input" value={deviceId} onChange={(event) => setDeviceId(event.target.value)}>
            <option value="" />
            {stock.map((device) => (
              <option key={device.id} value={device.id}>
                {device.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function PersonModal({ person, onClose, onSaved }: { person?: Person; onClose: () => void; onSaved: (saved: Person) => void }) {
  const [name, setName] = useState(person?.name ?? '')
  const [email, setEmail] = useState(person?.email ?? '')
  const [slackId, setSlackId] = useState(person?.slackId ?? '')
  const [area, setArea] = useState(person?.area ?? '')
  const [role, setRole] = useState(person?.role ?? '')
  const { busy, error, run } = useSubmit()
  const save = () =>
    run(async () => {
      const body = { name, email, slackId, area, role }
      const identityChanged = !!person && (email.trim().toLowerCase() !== (person.email ?? '') || slackId.trim() !== (person.slackId ?? ''))
      const saved = person ? await updatePerson<Person>(person.id, body, identityChanged) : await api.post<Person>('/api/people', body)
      onSaved(saved)
      onClose()
    })
  return (
    <Modal
      label={t.nav.people}
      title={person ? t.modals.personEdit : t.modals.personAdd}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || name.trim().length < 2} onClick={save}>
            {t.common.save}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="person-name">{t.modals.personName}</label>
        <input id="person-name" className="input" maxLength={120} value={name} onChange={(event) => setName(event.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="person-area">{t.modals.personArea}</label>
        <input id="person-area" className="input" maxLength={80} value={area} onChange={(event) => setArea(event.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="person-role">{t.modals.personRole}</label>
        <input id="person-role" className="input" maxLength={120} value={role} onChange={(event) => setRole(event.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="person-email">{t.modals.personEmail}</label>
        <input id="person-email" className="input" type="email" maxLength={200} value={email} onChange={(event) => setEmail(event.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="person-slack">{t.modals.personSlack}</label>
        <input id="person-slack" className="input mono" maxLength={20} value={slackId} onChange={(event) => setSlackId(event.target.value)} />
        <span className="hint">{t.modals.personSlackHint}</span>
      </div>
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}
