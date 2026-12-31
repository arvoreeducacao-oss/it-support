import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { type ImportDetail, api, useApi } from '../api.ts'
import { WhoNote, useSubmit } from '../components/modals.tsx'
import { ErrorBar, Modal } from '../components/ui.tsx'
import { when } from '../format.ts'
import { t } from '../i18n.ts'
import { itemPath } from './Inventory.tsx'
import { PageSkeleton } from '../components/states.tsx'

export function Imported() {
  const { id = '' } = useParams()
  const { data, error, reload } = useApi<ImportDetail>(`/api/inventory/imports/${encodeURIComponent(id)}`)
  const [asking, setAsking] = useState(false)
  const undo = useSubmit()

  if (!data) {
    return (
      <div className="page-import narrow">
        <ErrorBar message={error && t.common.failed(error)} />
        {!error && <PageSkeleton />}
      </div>
    )
  }

  const created = data.items.filter((item) => item.action === 'created').length
  const updated = data.items.length - created
  const peopleCreated = data.people?.created ?? 0
  const peopleUpdated = data.people?.updated ?? 0
  const withPeople = peopleCreated + peopleUpdated > 0

  const confirm = () =>
    undo.run(async () => {
      await api.post(`/api/inventory/imports/${data.id}/undo`)
      setAsking(false)
      await reload()
    })

  return (
    <div className="page-import narrow">
      <div className="crumb">
        <Link to="/inventory">{t.nav.inventory}</Link> / {t.imported.crumb}
      </div>
      <div className="ph">
        <div>
          <h1>{data.undoneAt ? t.imported.titleUndone : t.imported.title}</h1>
          <p>{t.imported.lead(data.fileName, data.sheet)}</p>
        </div>
        <div className="actions">
          <Link className="btn" to="/inventory">
            {t.imported.toInventory}
          </Link>
          {data.canUndo && (
            <button type="button" className="btn danger" onClick={() => setAsking(true)}>
              {t.imported.undo}
            </button>
          )}
        </div>
      </div>

      <div className={withPeople ? 'kpis three' : 'kpis two'}>
        {withPeople && (
          <div className="tile">
            <div className="l">{t.imported.peopleTile}</div>
            <div className="v">{peopleCreated}</div>
            <div className="s">{t.imported.peopleSub(peopleUpdated)}</div>
          </div>
        )}
        <div className="tile">
          <div className="l">{t.imported.createdTile}</div>
          <div className="v">{created}</div>
          <div className="s">{t.imported.createdSub}</div>
        </div>
        <div className="tile">
          <div className="l">{t.imported.updatedTile}</div>
          <div className="v">{updated}</div>
          <div className="s">{t.imported.updatedSub}</div>
        </div>
      </div>

      <p className="muted stamp">
        {t.imported.by(data.createdByName, when(data.createdAt))}
        {data.undoneAt && data.undoneByName ? ` ${t.imported.undoneBy(data.undoneByName, when(data.undoneAt))}` : ''}
        {data.canUndo ? ` ${t.imported.undoHint}` : ''}
      </p>

      <section className="card">
        <div className="card-h">
          <h2>{t.imported.items}</h2>
        </div>
        <div className="done-list">
          {data.items.map((item) => (
            <div key={`${item.action}-${item.id}`}>
              {item.present ? <Link to={itemPath(item.id)}>{item.title}</Link> : <span className="muted">{item.title}</span>}
              <span className="muted">{item.present ? (item.action === 'created' ? t.imported.actionCreated : t.imported.actionUpdated) : t.imported.gone}</span>
            </div>
          ))}
        </div>
      </section>

      {asking && (
        <Modal
          label={t.imported.undo}
          tone="bad"
          title={t.imported.undoTitle}
          lead={withPeople ? `${t.imported.undoLead(created, updated)} ${t.imported.undoPeople}` : t.imported.undoLead(created, updated)}
          onClose={() => setAsking(false)}
          footer={
            <>
              <WhoNote />
              <button type="button" className="btn" onClick={() => setAsking(false)}>
                {t.common.cancel}
              </button>
              <button type="button" className="btn danger" disabled={undo.busy} onClick={confirm}>
                {t.imported.undoSave}
              </button>
            </>
          }
        >
          {undo.error && <div className="err">{undo.error}</div>}
        </Modal>
      )}
    </div>
  )
}
