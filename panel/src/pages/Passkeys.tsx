import { useState } from 'react'
import { type Me, type PasskeySummary, api, useApi } from '../api.ts'
import { Avatar, ErrorBar } from '../components/ui.tsx'
import { ago, dayDate } from '../format.ts'
import { t } from '../i18n.ts'
import { passkeyErrorMessage, registerPasskey, signGrant } from '../passkey.ts'
import { EmptyState, SkeletonList } from '../components/states.tsx'

type PasskeyRow = PasskeySummary & { operatorName: string; approvedByName: string | null }

type PasskeyList = { keys: PasskeyRow[]; roots: { credentialId: string; owner: string; jwk: Record<string, string> }[] }

function StatusPill({ passkey, owner }: { passkey: PasskeySummary; owner: boolean }) {
  if (passkey.status === 'pending') return <span className="pill hot">{owner ? t.settings.passkeys.pendingForOwner : t.settings.passkeys.status.pending}</span>
  if (passkey.root) return <span className="pill ink">{t.settings.passkeys.status.root}</span>
  return <span className="pill ok">{t.settings.passkeys.status.active}</span>
}

export function PasskeysTab() {
  const me = useApi<Me>('/api/me')
  const list = useApi<PasskeyList>('/api/passkeys')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const owner = !!me.data?.admin

  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key)
    setError(null)
    try {
      await action()
      await list.reload()
    } catch (failure) {
      setError(passkeyErrorMessage(failure, t.passkey.cancelled))
    } finally {
      setBusy(null)
    }
  }

  const approve = (passkey: PasskeyRow) =>
    run(passkey.credentialId, async () => {
      const grant = await signGrant({ scope: 'key', approve: passkey.credentialId })
      await api.post(`/api/passkeys/${encodeURIComponent(passkey.credentialId)}/approve`, { grant })
    })

  const revoke = (passkey: PasskeyRow) => {
    if (!window.confirm(t.settings.passkeys.revokeConfirm(passkey.label, passkey.operatorName))) return
    void run(passkey.credentialId, async () => {
      const grant = await signGrant({ scope: 'key', revoke: passkey.credentialId })
      await api.post(`/api/passkeys/${encodeURIComponent(passkey.credentialId)}/revoke`, { grant })
    })
  }

  const addMine = () => {
    const label = window.prompt(t.passkey.register.label, '')
    if (!label?.trim()) return
    void run('add', () => registerPasskey(label.trim()))
  }

  const keys = list.data?.keys ?? []
  const waiting = keys.filter((key) => key.status === 'pending').length
  const roots = list.data?.roots ?? []

  return (
    <section>
      <div className="sec-h">
        <h2>{t.settings.passkeys.title}</h2>
        {owner && waiting > 0 && <span className="c">{t.settings.passkeys.waitingYou(waiting)}</span>}
        <button className="btn" style={{ marginLeft: 'auto' }} disabled={busy !== null} onClick={addMine}>
          {t.settings.passkeys.addMine}
        </button>
      </div>
      <p className="muted lead">{owner ? t.settings.passkeys.lead : t.settings.passkeys.leadOperator}</p>
      <ErrorBar message={error ?? list.error} />
      <div className="card passkeys-wrap">
        {keys.length === 0 ? (
          list.data ? (
            <EmptyState compact title={t.settings.passkeys.empty} />
          ) : (
            !list.error && <SkeletonList rows={2} />
          )
        ) : (
          <table className="t passkeys-table">
            <thead>
              <tr>
                {t.settings.passkeys.columns.map((column) => (
                  <th key={column}>{column}</th>
                ))}
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.map((passkey) => (
                <tr key={passkey.credentialId} className={passkey.status === 'pending' ? 'pending' : undefined}>
                  <td>
                    <div className="who">
                      <Avatar name={passkey.operatorName} />
                      <div>
                        <b>{passkey.operatorName}</b>
                        <span>{passkey.operator}</span>
                      </div>
                    </div>
                  </td>
                  <td>
                    {passkey.label}
                    <span className="sub">{t.settings.passkeys.created(ago(passkey.createdAt))}</span>
                  </td>
                  <td>
                    <StatusPill passkey={passkey} owner={owner} />
                  </td>
                  <td>{passkey.approvedAt ? t.settings.passkeys.approvedBy(dayDate(passkey.approvedAt), passkey.approvedByName ?? '') : t.common.dash}</td>
                  <td>{passkey.lastUsedAt ? ago(passkey.lastUsedAt) : t.settings.passkeys.never}</td>
                  <td className="passkey-actions">
                    {owner && !passkey.root && (
                      <button className="btn sm" disabled={busy !== null} onClick={() => revoke(passkey)}>
                        {passkey.status === 'pending' ? t.settings.passkeys.refuse : t.settings.passkeys.revoke}
                      </button>
                    )}
                    {owner && passkey.status === 'pending' && (
                      <button className="btn sm primary" disabled={busy !== null} onClick={() => void approve(passkey)}>
                        {t.settings.passkeys.approve}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {owner && roots.length > 0 && (
        <div className="card root-keys">
          <b style={{ fontWeight: 500 }}>{t.settings.passkeys.rootKeys}</b>
          <div className="muted" style={{ fontSize: 12.5 }}>
            {t.settings.passkeys.rootKeysLead}
          </div>
          <pre>{JSON.stringify(roots)}</pre>
          <button
            className="btn sm"
            style={{ marginTop: 8 }}
            onClick={() => {
              void navigator.clipboard.writeText(JSON.stringify(roots)).then(() => setCopied(true))
            }}
          >
            {copied ? t.settings.passkeys.copied : t.settings.passkeys.copy}
          </button>
        </div>
      )}
    </section>
  )
}
