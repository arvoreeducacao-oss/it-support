import { useEffect, useState } from 'react'
import { Navigate, NavLink, useParams } from 'react-router'
import { type TermSettings, api, useApi } from '../api.ts'
import { ErrorBar } from '../components/ui.tsx'
import { dayDate } from '../format.ts'
import { t } from '../i18n.ts'
import { PasskeysTab } from './Passkeys.tsx'
import { Skeleton } from '../components/states.tsx'
import { OperatorsTab, RulesTab } from './SettingsMore.tsx'

function Switch({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className={`switch${on ? ' on' : ''}`} onClick={() => onChange(!on)} />
}

type TermDraft = Pick<TermSettings, 'enabled' | 'summary' | 'body'>

function TermTab() {
  const saved = useApi<TermSettings>('/api/settings/terms')
  const [draft, setDraft] = useState<TermDraft | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  useEffect(() => {
    if (saved.data) setDraft({ enabled: saved.data.enabled, summary: saved.data.summary, body: saved.data.body })
  }, [saved.data])

  if (!draft || !saved.data) return saved.error ? <ErrorBar message={t.common.failed(saved.error)} /> : <SettingsSkeleton />

  const current = saved.data
  const changed = draft.enabled !== current.enabled || draft.summary !== current.summary || draft.body !== current.body
  const update = (next: Partial<TermDraft>) => {
    setDone(false)
    setDraft({ ...draft, ...next })
  }
  const save = async () => {
    setBusy(true)
    setFailure(null)
    try {
      saved.setData({ ...(await api.put<TermSettings>('/api/settings/terms', draft)), reachable: current.reachable })
      setDone(true)
    } catch (problem) {
      setFailure(problem instanceof Error ? problem.message : String(problem))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="terms-tab">
      <ErrorBar message={failure && t.common.failed(failure)} />
      <section className="card">
        <div className="card-h">
          <h2>{t.settings.terms.title}</h2>
        </div>
        <p className="muted lead-in">{t.settings.terms.lead}</p>
        <div className="set">
          <div className="body">
            <b>{t.settings.terms.enabled}</b>
            <span>{t.settings.terms.reach(current.reachable.length)}</span>
          </div>
          <Switch on={draft.enabled} label={t.settings.terms.enabled} onChange={(enabled) => update({ enabled })} />
        </div>
        <div className="set column">
          <label htmlFor="term-summary">{t.settings.terms.summary}</label>
          <textarea id="term-summary" className="ta" maxLength={600} rows={3} value={draft.summary} onChange={(event) => update({ summary: event.target.value })} />
        </div>
        <div className="set column">
          <label htmlFor="term-body">{t.settings.terms.body}</label>
          <textarea id="term-body" className="ta" maxLength={8000} rows={10} value={draft.body} onChange={(event) => update({ body: event.target.value })} />
          <span className="muted hint">
            {t.settings.terms.version(current.version, current.updatedByName, current.updatedAt && dayDate(current.updatedAt))} {current.draft && t.settings.terms.draft}{' '}
            {t.settings.terms.versionHint}
          </span>
        </div>
      </section>
      <div className="savebar">
        {done && <span className="muted">{t.settings.terms.saved}</span>}
        <button type="button" className="btn" disabled={!changed || busy} onClick={() => setDraft({ enabled: current.enabled, summary: current.summary, body: current.body })}>
          {t.settings.discard}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!changed || busy || draft.summary.trim().length < 20 || draft.body.trim().length < 20}
          onClick={save}
        >
          {t.settings.terms.save}
        </button>
      </div>
    </div>
  )
}

function SettingsSkeleton() {
  return (
    <section className="card sk-card" role="status" aria-label={t.common.loading} style={{ maxWidth: 720 }}>
      {Array.from({ length: 4 }, (_, row) => (
        <div className="sk-fact" key={row}>
          <div className="sk-lines">
            <Skeleton width={160} height={13} />
            <Skeleton width="60%" height={10} />
          </div>
          <Skeleton width={90} height={30} />
        </div>
      ))}
    </section>
  )
}

export function Settings() {
  const { tab = 'term' } = useParams()
  return (
    <div className="page-settings">
      <div className="ph">
        <div>
          <h1>{t.settings.title}</h1>
        </div>
      </div>
      <nav className="tabs" aria-label={t.settings.title}>
        <NavLink to="/settings/term" className={tab === 'term' ? 'on' : ''}>
          {t.settings.tabs.terms}
        </NavLink>
        <NavLink to="/settings/passkeys" className={tab === 'passkeys' ? 'on' : ''}>
          {t.settings.tabs.passkeys}
        </NavLink>
        <NavLink to="/settings/operators" className={tab === 'operators' ? 'on' : ''}>
          {t.settings.tabs.operators}
        </NavLink>
        <NavLink to="/settings/rules" className={tab === 'rules' ? 'on' : ''}>
          {t.settings.tabs.rules}
        </NavLink>
      </nav>
      {tab === 'term' ? (
        <TermTab />
      ) : tab === 'passkeys' ? (
        <PasskeysTab />
      ) : tab === 'operators' ? (
        <OperatorsTab />
      ) : tab === 'rules' ? (
        <RulesTab />
      ) : (
        <Navigate to="/settings" replace />
      )}
    </div>
  )
}
