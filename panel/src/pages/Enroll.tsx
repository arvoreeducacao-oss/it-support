import QRCode from 'qrcode'
import { type ReactNode, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { type DeviceKind, type Enrollment, type Me, type Person, api, useApi } from '../api.ts'
import { useGuardOnConfirm } from '../components/modals.tsx'
import { ErrorBar, LinuxIcon, MacIcon, PcIcon, PhoneIcon } from '../components/ui.tsx'
import { t } from '../i18n.ts'
import { confirmDevice, passkeyErrorMessage, startManagedEnrollment } from '../passkey.ts'
import { devicePath } from './Devices.tsx'

function CopyButton({ text, label, primary = false }: { text: string; label: string; primary?: boolean }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className={primary ? 'btn primary' : 'btn sm'}
      onClick={async () => {
        await navigator.clipboard.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1_500)
      }}
    >
      {copied ? t.common.copied : label}
    </button>
  )
}

function useQr(text: string | undefined, errorCorrectionLevel: 'L' | 'M' = 'M'): string | null {
  const [image, setImage] = useState<string | null>(null)
  useEffect(() => {
    if (!text) {
      setImage(null)
      return
    }
    void QRCode.toDataURL(text, { margin: 0, width: 600, errorCorrectionLevel, color: { dark: '#26251e', light: '#ffffff' } }).then(setImage)
  }, [text, errorCorrectionLevel])
  return image
}

function ArrivedCheck({ enrollment, onChange }: { enrollment: Enrollment; onChange: (next: Enrollment) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const device = enrollment.device!
  const guard = useGuardOnConfirm(device)
  const pending = t.enroll.check.reading
  const decide = async (choice: 'confirm' | 'refuse') => {
    setBusy(true)
    setError(null)
    try {
      const path = `/api/enrollments/${enrollment.id}/${choice}`
      onChange(choice === 'confirm' ? await confirmDevice<Enrollment>(path, device.id, guard.install) : await api.post<Enrollment>(path, {}))
    } catch (problem) {
      setError(t.common.failed(problem instanceof Error ? problem.message : String(problem)))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="arrived-check" role="status">
      <b>{t.enroll.check.title}</b>
      <dl className="facts">
        <div>
          <dt>{t.enroll.check.name}</dt>
          <dd className="mono">{device.meshName}</dd>
        </div>
        <div>
          <dt>{t.enroll.check.model}</dt>
          <dd>{device.model ?? pending}</dd>
        </div>
        <div>
          <dt>{t.enroll.check.serial}</dt>
          <dd className="mono">{device.serial ?? (device.kind === 'phone' ? (device.model ? t.enroll.check.phoneSerial : pending) : pending)}</dd>
        </div>
        <div>
          <dt>{t.enroll.check.system}</dt>
          <dd>{device.system || pending}</dd>
        </div>
      </dl>
      <span className="muted hint">
        {t.enroll.check.becomes(enrollment.displayName ?? device.meshName, enrollment.person?.name ?? null)} {t.enroll.check.hint}
      </span>
      {guard.install && <span className="muted hint">{t.modals.confirmGuard(device.kind)}</span>}
      {guard.blocked && <span className="muted hint">{guard.blocked}</span>}
      {error && <div className="err">{error}</div>}
      <div className="row">
        <button type="button" className="btn sm" disabled={busy} onClick={() => decide('refuse')}>
          {t.enroll.check.refuse}
        </button>
        <button type="button" className="btn sm primary" disabled={busy || !guard.ready || guard.blocked !== null} onClick={() => decide('confirm')}>
          {t.enroll.check.confirm}
        </button>
      </div>
    </div>
  )
}

const WAITING: Record<DeviceKind, string> = { phone: t.enroll.waitingPhone, pc: t.enroll.waitingPc, mac: t.enroll.waitingMac, linux: t.enroll.waitingLinux }

const KINDS: { kind: DeviceKind; icon: ReactNode; title: string; hint: string; placeholder: string; generate: string }[] = [
  { kind: 'phone', icon: <PhoneIcon size={20} />, title: t.enroll.phone, hint: t.enroll.phoneHint, placeholder: t.enroll.namePlaceholderPhone, generate: t.enroll.generatePhone },
  { kind: 'pc', icon: <PcIcon size={20} />, title: t.enroll.pc, hint: t.enroll.pcHint, placeholder: t.enroll.namePlaceholderPc, generate: t.enroll.generatePc },
  { kind: 'mac', icon: <MacIcon size={20} />, title: t.enroll.mac, hint: t.enroll.macHint, placeholder: t.enroll.namePlaceholderMac, generate: t.enroll.generateMac },
  { kind: 'linux', icon: <LinuxIcon size={20} />, title: t.enroll.linux, hint: t.enroll.linuxHint, placeholder: t.enroll.namePlaceholderLinux, generate: t.enroll.generateLinux },
]

function Waiting({ enrollment, onChange }: { enrollment: Enrollment; onChange: (next: Enrollment) => void }) {
  if (enrollment.status === 'arrived' && enrollment.device) return <ArrivedCheck enrollment={enrollment} onChange={onChange} />
  if (enrollment.status === 'claimed' && enrollment.device) {
    return (
      <div className="wait ok" role="status">
        <span className="pulse" />
        {t.enroll.arrived(enrollment.device.name)}
        {enrollment.guardInstall ? ` ${t.enroll.guardInstalling}` : ''}
        <Link className="btn sm" to={devicePath(enrollment.device.id)}>
          {t.enroll.open}
        </Link>
      </div>
    )
  }
  if (enrollment.status === 'expired') {
    return (
      <div className="wait" role="status">
        {t.enroll.expired}
      </div>
    )
  }
  return (
    <div className="wait" role="status">
      <span className="pulse" />
      {WAITING[enrollment.kind]}
    </div>
  )
}

function Steps({ steps, extra }: { steps: string[][]; extra?: ReactNode }) {
  return (
    <ol className="steps">
      {steps.map(([main, detail], index) => (
        <li key={main}>
          <div>
            {main}
            <span>{detail}</span>
            {index === 0 && extra}
          </div>
        </li>
      ))}
    </ol>
  )
}

function PhoneFlow({ enrollment, onChange }: { enrollment: Enrollment; onChange: (next: Enrollment) => void }) {
  const qr = useQr(enrollment.link)
  const downloads = useApi<{ androidApp: boolean; appLink: string | null }>('/api/downloads', 20 * 60_000)
  const appQr = useQr(downloads.data?.appLink ?? undefined)
  return (
    <div className="flow phone-flow">
      <div className="qrs">
        {appQr && (
          <figure className="qr-card">
            <figcaption>
              <b>{t.enroll.qrDownload}</b>
              <span>{t.enroll.qrDownloadNote}</span>
            </figcaption>
            <div className="qr" aria-label={t.enroll.qrDownload}>
              <img src={appQr} alt={t.enroll.qrDownload} />
            </div>
          </figure>
        )}
        <figure className="qr-card">
          <figcaption>
            <b>{t.enroll.qrEnroll}</b>
            <span>{t.enroll.qrEnrollNote}</span>
          </figcaption>
          <div className="qr" aria-label="QR de cadastro">
            {qr && <img src={qr} alt="QR de cadastro do celular" />}
          </div>
          <div className="muted qr-note">{t.enroll.qrNote}</div>
        </figure>
      </div>
      <div>
        <Steps
          steps={t.enroll.phoneSteps}
          extra={
            downloads.data?.androidApp && (
              <a className="btn sm" style={{ marginTop: 8 }} href="/api/downloads/android-app" download>
                {t.enroll.appDownload}
              </a>
            )
          }
        />
        <p className="muted" style={{ fontSize: 12.5, margin: '6px 0 0' }}>
          {t.enroll.phoneNote}
        </p>
        <div className="linkline">
          <code>{enrollment.link}</code>
          <CopyButton text={enrollment.link} label={t.enroll.copyLink} />
        </div>
        <Waiting enrollment={enrollment} onChange={onChange} />
      </div>
    </div>
  )
}

function ManagedPhoneFlow({ enrollment, provisioning, onChange }: { enrollment: Enrollment; provisioning: string | null; onChange: (next: Enrollment) => void }) {
  const qr = useQr(provisioning ?? undefined, 'L')
  return (
    <div className="flow phone-flow">
      <div className="qrs">
        <figure className="qr-card dense">
          <figcaption>
            <b>{t.enroll.qrManaged}</b>
            <span>{t.enroll.qrManagedNote}</span>
          </figcaption>
          <div className="qr" aria-label={t.enroll.qrManaged}>
            {qr && <img src={qr} alt={t.enroll.qrManaged} />}
          </div>
          <div className="muted qr-note">{t.enroll.managedOnce}</div>
        </figure>
      </div>
      <div>
        <Steps steps={t.enroll.managedSteps} />
        <p className="muted" style={{ fontSize: 12.5, margin: '6px 0 0' }}>
          {t.enroll.managedNote}
        </p>
        <Waiting enrollment={enrollment} onChange={onChange} />
      </div>
    </div>
  )
}

function PcFlow({ enrollment, onChange }: { enrollment: Enrollment; onChange: (next: Enrollment) => void }) {
  const installer = (arch: string) => `/api/enrollments/${enrollment.id}/installer?arch=${arch}`
  return (
    <div className="flow">
      <div>
        <div className="qr pc">
          <span className="big">
            <PcIcon size={26} />
          </span>
          <a className="btn primary" href={installer('x64')} download>
            {t.enroll.download}
          </a>
          <span className="muted" style={{ fontSize: 12 }}>
            {t.enroll.downloadHint}
          </span>
          <span className="muted" style={{ fontSize: 11.5 }}>
            {t.enroll.otherArch}{' '}
            <a href={installer('x86')} download style={{ textDecoration: 'underline' }}>
              32 bits
            </a>{' '}
            ·{' '}
            <a href={installer('arm64')} download style={{ textDecoration: 'underline' }}>
              ARM
            </a>
          </span>
        </div>
        <div className="muted" style={{ fontSize: 12, marginTop: 8, textAlign: 'center' }}>
          {t.enroll.inviteNote}
        </div>
      </div>
      <div>
        <Steps steps={t.enroll.pcSteps} />
        <div className="linkline">
          <code>{enrollment.link}</code>
          <CopyButton text={enrollment.link} label={t.enroll.copyInvite} />
        </div>
        <Waiting enrollment={enrollment} onChange={onChange} />
      </div>
    </div>
  )
}

function MacFlow({ enrollment, onChange }: { enrollment: Enrollment; onChange: (next: Enrollment) => void }) {
  const installer = `/api/enrollments/${enrollment.id}/installer?arch=mac`
  return (
    <div className="flow">
      <div>
        <div className="qr pc">
          <span className="big">
            <MacIcon size={26} />
          </span>
          <a className="btn primary" href={installer} download>
            {t.enroll.download}
          </a>
          <span className="muted" style={{ fontSize: 12 }}>
            {t.enroll.downloadHintMac}
          </span>
        </div>
        <div className="muted" style={{ fontSize: 12, marginTop: 8, textAlign: 'center' }}>
          {t.enroll.inviteNote}
        </div>
      </div>
      <div>
        <Steps steps={t.enroll.macSteps} />
        <p className="muted" style={{ fontSize: 12.5, margin: '6px 0 0' }}>
          {t.enroll.macNote}
        </p>
        <div className="linkline">
          <code>{enrollment.link}</code>
          <CopyButton text={enrollment.link} label={t.enroll.copyInvite} />
        </div>
        <Waiting enrollment={enrollment} onChange={onChange} />
      </div>
    </div>
  )
}

function LinuxFlow({ enrollment, onChange }: { enrollment: Enrollment; onChange: (next: Enrollment) => void }) {
  const command = enrollment.command
  return (
    <div className="flow">
      <div>
        <div className="qr pc">
          <span className="big">
            <LinuxIcon size={26} />
          </span>
          {command && <CopyButton text={command} label={t.enroll.copyCommand} primary />}
          <span className="muted" style={{ fontSize: 12 }}>
            {t.enroll.downloadHintLinux}
          </span>
        </div>
        <div className="muted" style={{ fontSize: 12, marginTop: 8, textAlign: 'center' }}>
          {t.enroll.commandNote}
        </div>
      </div>
      <div>
        <Steps steps={t.enroll.linuxSteps} />
        <p className="muted" style={{ fontSize: 12.5, margin: '6px 0 0' }}>
          {t.enroll.linuxNote}
        </p>
        {command && (
          <div className="linkline">
            <code>{command}</code>
            <CopyButton text={command} label={t.enroll.copyCommandShort} />
          </div>
        )}
        <Waiting enrollment={enrollment} onChange={onChange} />
      </div>
    </div>
  )
}

export function Enroll() {
  const [params] = useSearchParams()
  const people = useApi<Person[]>('/api/people')
  const admin = useApi<Me>('/api/me').data?.admin === true
  const managedAvailable = useApi<{ androidApp: boolean; managedPhones?: boolean }>('/api/downloads').data?.managedPhones === true
  const [kind, setKind] = useState<DeviceKind>(KINDS.find((option) => option.kind === params.get('kind'))?.kind ?? 'phone')
  const [personId, setPersonId] = useState(params.get('person') ?? '')
  const [name, setName] = useState('')
  const [test, setTest] = useState(params.get('test') === '1')
  const [managed, setManaged] = useState(false)
  const [provisioning, setProvisioning] = useState<string | null>(null)
  const [enrollmentId, setEnrollmentId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const enrollment = useApi<Enrollment>(enrollmentId ? `/api/enrollments/${enrollmentId}` : null, 3_000)
  const current = enrollment.data

  const generate = async () => {
    setBusy(true)
    setError(null)
    try {
      const body = {
        kind,
        personId: personId ? Number(personId) : null,
        displayName: name.trim() || null,
        test: admin && test,
      }
      const created = managedChosen
        ? await startManagedEnrollment<Enrollment>(body, admin && test ? 'test' : 'phone')
        : await api.post<Enrollment>('/api/enrollments', body)
      setProvisioning(created.provisioning ?? null)
      setEnrollmentId(created.id)
      enrollment.setData(created)
    } catch (problem) {
      setError(t.common.failed(passkeyErrorMessage(problem, t.passkey.cancelled)))
    } finally {
      setBusy(false)
    }
  }

  const managedChosen = kind === 'phone' && managed && managedAvailable

  const restart = () => {
    setEnrollmentId(null)
    setProvisioning(null)
    enrollment.setData(undefined)
    setName('')
  }

  const locked = enrollmentId !== null
  const chooseKind = (next: DeviceKind) => {
    if (locked) return
    setKind(next)
  }

  return (
    <div className="page-enroll">
      <div className="crumb">
        <Link to="/devices">{t.nav.devices}</Link> / {t.enroll.crumb}
      </div>
      <div className="narrow">
        <div className="ph" style={{ marginBottom: 18 }}>
          <div>
            <h1>{t.enroll.title}</h1>
            <p>{t.enroll.lead}</p>
          </div>
        </div>

        <ErrorBar message={error ?? (enrollment.error && t.common.failed(enrollment.error))} />

        <div className="kinds" role="radiogroup" aria-label={t.enroll.title}>
          {KINDS.map((option) => (
            <button
              key={option.kind}
              type="button"
              role="radio"
              aria-checked={kind === option.kind}
              className={`kindc${kind === option.kind ? ' on' : ''}`}
              onClick={() => chooseKind(option.kind)}
              disabled={locked && kind !== option.kind}
            >
              <span className="ic">{option.icon}</span>
              <div>
                <b>{option.title}</b>
                <span>{option.hint}</span>
              </div>
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 12, marginBottom: 18, flexWrap: 'wrap' }}>
          <div className="field" style={{ flex: 1, minWidth: 240 }}>
            <label htmlFor="enroll-person">{t.enroll.forWhom}</label>
            <select id="enroll-person" className="input" value={personId} disabled={locked} onChange={(event) => setPersonId(event.target.value)}>
              <option value="">{t.enroll.stock}</option>
              {(people.data ?? []).map((person) => (
                <option key={person.id} value={person.id}>
                  {person.area ? `${person.name} · ${person.area}` : person.name}
                </option>
              ))}
            </select>
            <span className="hint">{t.enroll.forWhomHint}</span>
          </div>
          <div className="field" style={{ flex: 1, minWidth: 240 }}>
            <label htmlFor="enroll-name">{t.enroll.name}</label>
            <input
              id="enroll-name"
              className="input mono"
              style={{ fontSize: 13 }}
              maxLength={80}
              disabled={locked}
              placeholder={KINDS.find((option) => option.kind === kind)?.placeholder}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <span className="hint">{t.enroll.nameHint}</span>
          </div>
        </div>

        {admin && (
          <label className="check" style={{ margin: '0 0 18px' }}>
            <input type="checkbox" checked={test} disabled={locked} onChange={(event) => setTest(event.target.checked)} />
            <span>
              <b style={{ fontWeight: 500 }}>{t.enroll.test}</b>
              <span className="hint" style={{ display: 'block', color: 'var(--muted)', fontSize: 12 }}>
                {t.enroll.testHint}
              </span>
            </span>
          </label>
        )}

        {kind === 'phone' && managedAvailable && (
          <label className="check" style={{ margin: '0 0 18px' }}>
            <input type="checkbox" checked={managed} disabled={locked} onChange={(event) => setManaged(event.target.checked)} />
            <span>
              <b style={{ fontWeight: 500 }}>{t.enroll.managed}</b>
              <span className="hint" style={{ display: 'block', color: 'var(--muted)', fontSize: 12 }}>
                {t.enroll.managedHint}
              </span>
            </span>
          </label>
        )}

        <section className="card">
          {current ? (
            <>
              {current.kind === 'phone' && current.managed ? (
                <ManagedPhoneFlow enrollment={current} provisioning={provisioning} onChange={enrollment.setData} />
              ) : current.kind === 'phone' ? (
                <PhoneFlow enrollment={current} onChange={enrollment.setData} />
              ) : current.kind === 'mac' ? (
                <MacFlow enrollment={current} onChange={enrollment.setData} />
              ) : current.kind === 'linux' ? (
                <LinuxFlow enrollment={current} onChange={enrollment.setData} />
              ) : (
                <PcFlow enrollment={current} onChange={enrollment.setData} />
              )}
              <div style={{ padding: '0 22px 18px', textAlign: 'right' }}>
                <button type="button" className="btn sm ghost" onClick={restart}>
                  {t.enroll.restart}
                </button>
              </div>
            </>
          ) : (
            <div className="empty">
              {t.enroll.generateLead}
              <div>
                <button type="button" className="btn primary" disabled={busy} onClick={generate}>
                  {managedChosen ? t.enroll.generateManaged : KINDS.find((option) => option.kind === kind)?.generate}
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
