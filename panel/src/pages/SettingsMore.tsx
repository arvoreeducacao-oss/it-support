import { useEffect, useState } from 'react'
import { type DeviceRules, type OperatorRoster, api, useApi } from '../api.ts'
import { aiRunsCommands } from '../config.ts'
import { EmptyState, Skeleton, SkeletonRows } from '../components/states.tsx'
import { Avatar, ErrorBar } from '../components/ui.tsx'
import { ago } from '../format.ts'
import { t } from '../i18n.ts'

export function OperatorsTab() {
  const { data, error } = useApi<OperatorRoster>('/api/settings/operators')
  const copy = t.settings.operators
  return (
    <div>
      <section>
        <div className="sec-h">
          <h2>{copy.title}</h2>
          {data && <span className="c">{data.operators.length}</span>}
        </div>
        <p className="muted lead">{copy.lead}</p>
        <ErrorBar message={error && t.common.failed(error)} />
        {data && !data.fromFile && <p className="muted lead">{copy.noFile}</p>}
        <div className="card table-wrap">
          <table className="t">
            <thead>
              <tr>
                {copy.columns.map((column) => (
                  <th key={column}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {!data && !error && <SkeletonRows columns={5} rows={4} />}
              {data && data.operators.length === 0 && (
                <tr className="no-hover">
                  <td colSpan={5}>
                    <EmptyState compact title={copy.empty} />
                  </td>
                </tr>
              )}
              {data?.operators.map((operator) => (
                <tr key={operator.email}>
                  <td>
                    <div className="who">
                      <Avatar name={operator.name} />
                      <div>
                        <b>{operator.name}</b>
                        <span>{operator.email}</span>
                      </div>
                    </div>
                  </td>
                  <td>{operator.admin ? <span className="pill ink">{copy.admin}</span> : <span className="pill">{copy.operator}</span>}</td>
                  <td>
                    <span className={`pill${operator.passkeys === 0 ? ' warn' : ' ok'}`}>{copy.passkeys(operator.passkeys)}</span>
                  </td>
                  <td title={copy.alertsHint}>{operator.alerts ? copy.yes : <span className="nil">{t.common.dash}</span>}</td>
                  <td className="muted">{operator.lastSeen ? t.time.agoPhrase(ago(operator.lastSeen)) : copy.never}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}

function Percent({ id, label, value, onChange }: { id: string; label: string; value: number; onChange: (value: number) => void }) {
  return (
    <label className="rule-field" htmlFor={id}>
      <span>{label}</span>
      <span className="pct">
        <input id={id} className="input" type="number" min={1} max={99} value={value} onChange={(event) => onChange(Number(event.target.value))} />%
      </span>
    </label>
  )
}

export function RulesTab() {
  const saved = useApi<DeviceRules>('/api/settings/device-rules')
  const [draft, setDraft] = useState<DeviceRules | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const copy = t.settings.rules

  useEffect(() => {
    if (saved.data) setDraft(saved.data)
  }, [saved.data])

  if (!draft || !saved.data) {
    return saved.error ? (
      <ErrorBar message={t.common.failed(saved.error)} />
    ) : (
      <section className="card sk-card" role="status" aria-label={t.common.loading} style={{ maxWidth: 720 }}>
        {[0, 1].map((row) => (
          <div className="sk-fact" key={row}>
            <div className="sk-lines">
              <Skeleton width={180} height={13} />
              <Skeleton width="60%" height={10} />
            </div>
            <Skeleton width={160} height={30} />
          </div>
        ))}
      </section>
    )
  }

  const valid = [draft.diskWarn, draft.diskBad, draft.batteryWarn, draft.batteryBad].every((value) => Number.isInteger(value) && value >= 1 && value <= 99) && draft.diskWarn < draft.diskBad && draft.batteryWarn > draft.batteryBad
  const changed = JSON.stringify(draft) !== JSON.stringify(saved.data)
  const update = (next: Partial<DeviceRules>) => {
    setDone(false)
    setDraft({ ...draft, ...next })
  }
  const save = async () => {
    setBusy(true)
    setFailure(null)
    try {
      const result = await api.put<DeviceRules>('/api/settings/device-rules', draft)
      saved.setData(result)
      setDraft(result)
      setDone(true)
    } catch (problem) {
      setFailure(problem instanceof Error ? problem.message : String(problem))
    } finally {
      setBusy(false)
    }
  }
  const fixed = [copy.fixed.unrecognized, copy.fixed.guard, aiRunsCommands ? copy.fixed.aiAuto : copy.fixed.aiApproval, copy.fixed.scope]

  return (
    <>
      <ErrorBar message={failure && t.common.failed(failure)} />
      <div className="grid">
        <div>
          <div className="sec-h">
            <h2>{copy.title}</h2>
          </div>
          <p className="muted lead">{copy.lead}</p>
          <div className="card">
            <div className="set rule">
              <div className="body">
                <b>{copy.disk}</b>
                <span>{copy.diskHint}</span>
                <span className="scale">{copy.diskScale(draft.diskWarn, draft.diskBad)}</span>
              </div>
              <div className="rule-fields">
                <Percent id="rule-disk-warn" label={copy.warn} value={draft.diskWarn} onChange={(value) => update({ diskWarn: value })} />
                <Percent id="rule-disk-bad" label={copy.bad} value={draft.diskBad} onChange={(value) => update({ diskBad: value })} />
              </div>
            </div>
            <div className="set rule">
              <div className="body">
                <b>{copy.battery}</b>
                <span>{copy.batteryHint}</span>
                <span className="scale">{copy.batteryScale(draft.batteryWarn, draft.batteryBad)}</span>
              </div>
              <div className="rule-fields">
                <Percent id="rule-battery-warn" label={copy.warn} value={draft.batteryWarn} onChange={(value) => update({ batteryWarn: value })} />
                <Percent id="rule-battery-bad" label={copy.bad} value={draft.batteryBad} onChange={(value) => update({ batteryBad: value })} />
              </div>
            </div>
          </div>
          {!valid && <p className="rule-error">{copy.invalid}</p>}
        </div>
        <aside>
          <section className="card">
            <div className="card-h">
              <h2>{copy.fixedTitle}</h2>
            </div>
            {fixed.map(([title, text]) => (
              <div className="set" key={`${title}-${text}`}>
                <div className="body">
                  <b>{title}</b>
                  <span>{text}</span>
                </div>
              </div>
            ))}
          </section>
        </aside>
      </div>
      <div className="savebar">
        {done && <span className="muted">{copy.saved}</span>}
        <button type="button" className="btn" disabled={!changed || busy} onClick={() => setDraft(saved.data ?? draft)}>
          {t.settings.discard}
        </button>
        <button type="button" className="btn primary" disabled={!changed || !valid || busy} onClick={save}>
          {copy.save}
        </button>
      </div>
    </>
  )
}
