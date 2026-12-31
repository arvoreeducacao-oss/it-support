import { useState } from 'react'
import { Link } from 'react-router'
import { type Approval, type Me, type Overview as OverviewData, useApi } from '../api.ts'
import { ApproveModal, rejectApproval } from '../components/modals.tsx'
import { EmptyState, Skeleton, SkeletonEvents, SkeletonList } from '../components/states.tsx'
import { Avatar, ErrorBar } from '../components/ui.tsx'
import { ago, auditSentence, firstName, localHour, when } from '../format.ts'
import { aiRunsCommands } from '../config.ts'
import { t } from '../i18n.ts'
import { devicePath } from './Devices.tsx'

function Tile({ label, value, sub, small, tone, loading }: { label: string; value: string; sub: string; small?: string; tone?: 'ok'; loading?: boolean }) {
  return (
    <div className="tile">
      <div className="l">{label}</div>
      {loading ? (
        <>
          <div className="v">
            <Skeleton width={56} height={30} />
          </div>
          <div className="s">
            <Skeleton width="75%" height={10} />
          </div>
        </>
      ) : (
        <>
          <div className={`v${tone ? ` ${tone}` : ''}`}>
            {value} {small && <small>{small}</small>}
          </div>
          <div className="s">{sub}</div>
        </>
      )}
    </div>
  )
}

export function Overview() {
  const me = useApi<Me>('/api/me')
  const { data, error, reload } = useApi<OverviewData>('/api/overview', 10_000)
  const [approving, setApproving] = useState<Approval | null>(null)

  const needs = data?.needsYou ?? []
  const name = me.data ? firstName(me.data.name) : ''

  return (
    <div className="page-overview">
      <div className="ph">
        <div>
          <h1>{name ? t.overview.greeting(localHour(), name) : ' '}</h1>
          <p>{data ? t.overview.waiting(needs.length) : ' '}</p>
        </div>
        <div className="actions">
          <Link className="btn" to="/devices/new">
            {t.overview.enroll}
          </Link>
        </div>
      </div>

      <ErrorBar message={error ? t.common.failed(error) : data && !data.fleetReachable ? t.common.unreachable : null} />

      <div className="kpis">
        <Tile
          label={t.overview.kpiOnline}
          loading={!data && !error}
          value={data ? String(data.devices.online) : t.common.dash}
          small={data ? t.overview.of(data.devices.total) : undefined}
          sub={data ? t.overview.split(data.devices.pcs, data.devices.phones) : ''}
        />
      </div>

      <div className="cols">
        <section className="card">
          <div className="card-h">
            <h2>{t.overview.needsYou}</h2>
            {data && <span className="c">{needs.length}</span>}
          </div>
          {!data && !error && <SkeletonList />}
          {data && needs.length === 0 && (
            <EmptyState icon="calm" compact title={t.overview.nothing} hint={aiRunsCommands ? t.overview.nothingHint : t.overview.nothingHintWithApprovals} />
          )}
          {needs.map((item) =>
            item.type === 'unrecognized' ? (
              <div className="list-i" key={`u-${item.device.id}`}>
                <span className="av">?</span>
                <div className="body">
                  <span className="kind bad">{t.overview.unrecognizedKind}</span>
                  <b>{t.overview.unrecognizedTitle(item.device.name)}</b>
                  <span>{t.overview.unrecognizedHint}</span>
                </div>
                <Link className="btn sm primary" to={devicePath(item.device.id)}>
                  {t.overview.confirm}
                </Link>
              </div>
            ) : item.type === 'approval' ? (
              <div className="list-i" key={item.id}>
                <span className="av ai">{t.common.ai}</span>
                <div className="body">
                  <span className="kind hot">{t.overview.approvalKind(item.deviceName)}</span>
                  <b>{item.reason}</b>
                  <span>{t.overview.approvalBy(item.requestedByName ?? item.requestedBy, t.time.agoPhrase(ago(item.createdAt)))}</span>
                </div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={async () => {
                    await rejectApproval(item.id).catch(() => undefined)
                    void reload()
                  }}
                >
                  {t.overview.reject}
                </button>
                <button type="button" className="btn sm primary" onClick={() => setApproving(item)}>
                  {t.overview.approve}
                </button>
              </div>
            ) : (
              <div className="list-i" key={item.device.id}>
                <Avatar name={item.device.person?.name ?? item.device.name} />
                <div className="body">
                  <span className="kind bad">{item.device.health?.metric === 'disk' ? t.overview.diskKind : t.overview.batteryKind}</span>
                  <b>
                    {item.device.health?.metric === 'disk'
                      ? t.overview.diskFull(item.device.name, item.device.health.percent)
                      : t.overview.batteryLow(item.device.name, item.device.health?.percent ?? 0)}
                  </b>
                  <span>{item.device.person?.name ?? t.common.nobody}</span>
                </div>
                <Link className="btn sm" to={devicePath(item.device.id)}>
                  {t.overview.seeDevice}
                </Link>
              </div>
            ),
          )}
        </section>

        <section className="card">
          <div className="card-h">
            <h2>{t.overview.now}</h2>
            <span className="c">{t.overview.today}</span>
            <Link className="r muted" to="/log" style={{ fontSize: 12 }}>
              {t.overview.seeLog}
            </Link>
          </div>
          {!data && !error && <SkeletonEvents rows={3} />}
          {data && data.today.length === 0 && <EmptyState icon="calm" compact title={t.overview.quietToday} />}
          {(data?.today ?? []).map((event) => (
            <div className="ev" key={event.id}>
              <div className="w">{when(event.at)}</div>
              <div className="x">
                {auditSentence(event)} {event.deviceName && <span className="on">· {event.deviceName}</span>}
              </div>
            </div>
          ))}
        </section>
      </div>

      {approving && (
        <ApproveModal
          approvalId={approving.id}
          deviceName={approving.deviceName}
          command={approving.command}
          reason={approving.reason}
          onClose={() => setApproving(null)}
          onDone={reload}
        />
      )}
    </div>
  )
}
