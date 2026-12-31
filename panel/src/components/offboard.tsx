import { useState } from 'react'
import { api } from '../api.ts'
import { localDay } from '../format.ts'
import { t } from '../i18n.ts'
import { useSubmit } from './modals.tsx'
import { Modal } from './ui.tsx'

type Leaver = { id: number; name: string }

export function OffboardModal({ person, holding, onClose, onSaved }: { person: Leaver; holding: number; onClose: () => void; onSaved: () => void }) {
  const [lastDay, setLastDay] = useState(localDay())
  const [collect, setCollect] = useState(holding > 0)
  const { busy, error, run } = useSubmit()
  const save = () =>
    run(async () => {
      await api.post(`/api/people/${person.id}/offboard`, { lastDay, collect })
      onSaved()
      onClose()
    })
  return (
    <Modal
      label={t.nav.people}
      tone="bad"
      title={t.offboard.title(person.name)}
      lead={t.offboard.lead}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy || !/^\d{4}-\d{2}-\d{2}$/.test(lastDay)} onClick={save}>
            {t.offboard.confirm}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="offboard-day">{t.offboard.lastDay}</label>
        <input id="offboard-day" className="input" type="date" value={lastDay} onChange={(event) => setLastDay(event.target.value)} />
        <span className="hint">{t.offboard.lastDayHint}</span>
      </div>
      {holding > 0 ? (
        <label className="check">
          <input type="checkbox" checked={collect} onChange={(event) => setCollect(event.target.checked)} />
          <span>{t.offboard.collect(holding)}</span>
        </label>
      ) : (
        <p className="muted offboard-note">{t.offboard.nothingToCollect}</p>
      )}
      <p className="muted offboard-note">{t.offboard.accounts}</p>
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}

export function ReinstateModal({ person, onClose, onSaved }: { person: Leaver; onClose: () => void; onSaved: () => void }) {
  const { busy, error, run } = useSubmit()
  const save = () =>
    run(async () => {
      await api.post(`/api/people/${person.id}/reinstate`)
      onSaved()
      onClose()
    })
  return (
    <Modal
      label={t.nav.people}
      title={t.offboard.reinstateTitle(person.name)}
      lead={t.offboard.reinstateLead}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={save}>
            {t.offboard.reinstate}
          </button>
        </>
      }
    >
      {error && <div className="err">{error}</div>}
    </Modal>
  )
}
