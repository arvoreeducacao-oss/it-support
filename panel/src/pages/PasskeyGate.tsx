import { useEffect, useState } from 'react'
import type { Me } from '../api.ts'
import { ErrorBar } from '../components/ui.tsx'
import { t } from '../i18n.ts'
import { passkeyErrorMessage, passkeysSupported, registerPasskey, signInWithPasskey } from '../passkey.ts'

const WAITING_REFRESH_MS = 5_000

function SignOut() {
  return (
    <a href="/oauth2/sign_out" className="passkey-gate-link">
      {t.passkey.signOut}
    </a>
  )
}

function RegisterCard({ me, onRegistered, onCancel }: { me: Me; onRegistered: () => void; onCancel?: () => void }) {
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async () => {
    setBusy(true)
    setError(null)
    try {
      await registerPasskey(label.trim())
      onRegistered()
    } catch (failure) {
      setError(passkeyErrorMessage(failure, t.passkey.cancelled))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="passkey-gate-card" aria-labelledby="gate-register">
      <p className="passkey-gate-eyebrow">{t.passkey.register.eyebrow}</p>
      <h1 id="gate-register">{t.passkey.register.title}</h1>
      <p className="passkey-gate-lead">{t.passkey.register.lead}</p>
      <ErrorBar message={error} />
      <label className="passkey-gate-field">
        <span>{t.passkey.register.label}</span>
        <input className="input" value={label} maxLength={60} placeholder={t.passkey.register.placeholder} onChange={(event) => setLabel(event.target.value)} />
      </label>
      <button className="btn primary gate-primary" disabled={busy || !label.trim()} onClick={() => void submit()}>
        {t.passkey.register.button}
      </button>
      <p className="passkey-gate-who">
        {me.admin && me.passkey.active === 0 ? t.passkey.register.rootAfter : t.passkey.register.after}
        {onCancel && (
          <>
            {' · '}
            <button className="passkey-gate-link" onClick={onCancel}>
              {t.common.cancel}
            </button>
          </>
        )}
      </p>
    </section>
  )
}

function ConfirmCard({ me, onSignedIn, onAddAnother }: { me: Me; onSignedIn: () => void; onAddAnother: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await signInWithPasskey()
      onSignedIn()
    } catch (failure) {
      setError(passkeyErrorMessage(failure, t.passkey.cancelled))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="passkey-gate-card" aria-labelledby="gate-confirm">
      <p className="passkey-gate-eyebrow">{t.passkey.confirm.eyebrow}</p>
      <h1 id="gate-confirm">{t.passkey.confirm.title}</h1>
      <p className="passkey-gate-lead">{t.passkey.confirm.lead}</p>
      <ErrorBar message={error} />
      <button className="btn primary gate-primary" disabled={busy} onClick={() => void confirm()} autoFocus>
        {t.passkey.confirm.button}
      </button>
      <p className="passkey-gate-who">
        {me.email} · <SignOut />
      </p>
      <p className="passkey-gate-help">
        <b>{t.passkey.confirm.lostTitle}</b>
        <br />
        {t.passkey.confirm.lostBody}{' '}
        <button className="passkey-gate-link" onClick={onAddAnother}>
          {t.passkey.confirm.addAnother}
        </button>
      </p>
    </section>
  )
}

function WaitingCard({ me, onAddAnother, refresh }: { me: Me; onAddAnother: () => void; refresh: () => void }) {
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh()
    }, WAITING_REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])
  return (
    <section className="passkey-gate-card" aria-labelledby="gate-waiting">
      <p className="passkey-gate-eyebrow">{t.passkey.waiting.eyebrow}</p>
      <h1 id="gate-waiting">{t.passkey.waiting.title}</h1>
      <p className="passkey-gate-lead">{t.passkey.waiting.lead(me.passkey.pending)}</p>
      <div className="passkey-gate-wait" role="status">
        <span className="passkey-gate-pulse" />
        <div>{t.passkey.waiting.note}</div>
      </div>
      <p className="passkey-gate-who">
        <button className="passkey-gate-link" onClick={onAddAnother}>
          {t.passkey.confirm.addAnother}
        </button>
        {' · '}
        <SignOut />
      </p>
    </section>
  )
}

export function PasskeyGate({ me, refresh }: { me: Me; refresh: () => void }) {
  const [adding, setAdding] = useState(false)
  const registered = () => {
    setAdding(false)
    refresh()
  }
  let card
  if (!passkeysSupported()) card = <section className="passkey-gate-card"><p className="passkey-gate-lead">{t.passkey.unsupported}</p></section>
  else if (adding || (me.passkey.active === 0 && me.passkey.pending === 0))
    card = <RegisterCard me={me} onRegistered={registered} onCancel={adding ? () => setAdding(false) : undefined} />
  else if (me.passkey.active > 0) card = <ConfirmCard me={me} onSignedIn={refresh} onAddAnother={() => setAdding(true)} />
  else card = <WaitingCard me={me} onAddAnother={() => setAdding(true)} refresh={refresh} />
  return (
    <div className="passkey-gate">
      <header className="passkey-gate-top">
        <span className="dot" />
        {t.brand}
        <small>{t.company}</small>
      </header>
      <main className="passkey-gate-main">{card}</main>
    </div>
  )
}
