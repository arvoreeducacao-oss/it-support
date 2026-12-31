import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { type Device, type DeviceKind, type DeviceState, deviceSegment, useApi } from '../api.ts'
import { EmptyState, NoMatchRow, SkeletonRows } from '../components/states.tsx'
import { Avatar, Connection, DevicePill, ErrorBar, GuardMissingPill, HealthCell, KindIcon } from '../components/ui.tsx'
import { deviceSubtitle } from '../format.ts'
import { t } from '../i18n.ts'

type HealthFilter = 'any' | 'bad' | 'ok' | 'unknown'
type GuardFilter = 'any' | 'missing' | 'on'

export function devicePath(id: string): string {
  return `/devices/${deviceSegment(id)}`
}

function matchesHealth(device: Device, filter: HealthFilter): boolean {
  if (filter === 'any') return true
  if (filter === 'unknown') return !device.health
  if (filter === 'bad') return device.health?.level === 'bad' || device.health?.level === 'warn'
  return device.health?.level === 'ok'
}

export function Devices() {
  const navigate = useNavigate()
  const { data, error } = useApi<Device[]>('/api/devices', 10_000)
  const [kind, setKind] = useState<'all' | DeviceKind>('all')
  const [state, setState] = useState<'any' | DeviceState>('any')
  const [health, setHealth] = useState<HealthFilter>('any')
  const [guard, setGuard] = useState<GuardFilter>('any')
  const [search, setSearch] = useState('')

  const devices = data ?? []
  const counts = { all: devices.length, pc: devices.filter((d) => d.kind === 'pc').length, phone: devices.filter((d) => d.kind === 'phone').length }
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return devices.filter(
      (device) =>
        (kind === 'all' || device.kind === kind) &&
        (state === 'any' || device.state === state) &&
        matchesHealth(device, health) &&
        (guard === 'any' || (guard === 'missing' ? device.guardMissing : device.guarded)) &&
        (!needle || [device.name, device.meshName, device.person?.name ?? ''].some((text) => text.toLowerCase().includes(needle))),
    )
  }, [devices, kind, state, health, guard, search])
  const missing = devices.filter((device) => device.guardMissing).length
  const clearFilters = () => {
    setKind('all')
    setState('any')
    setHealth('any')
    setGuard('any')
    setSearch('')
  }

  return (
    <div className="page-devices">
      <div className="ph">
        <div>
          <h1>{t.devices.title}</h1>
          <p>{t.devices.lead}</p>
        </div>
        <div className="actions">
          <Link className="btn primary" to="/devices/new">
            {t.devices.enroll}
          </Link>
        </div>
      </div>

      <ErrorBar message={error && t.common.failed(error)} />

      <div className="toolbar">
        <div className="seg" role="group">
          {(['all', 'pc', 'phone'] as const).map((option) => (
            <button key={option} type="button" className={kind === option ? 'on' : ''} aria-pressed={kind === option} onClick={() => setKind(option)}>
              {option === 'all' ? t.devices.all : option === 'pc' ? t.devices.pcs : t.devices.phones} {data && <span className="n">{counts[option]}</span>}
            </button>
          ))}
        </div>
        <select className="input filter" value={state} onChange={(event) => setState(event.target.value as typeof state)} aria-label={t.devices.columns[2]}>
          <option value="any">{t.devices.stateAny}</option>
          {(Object.keys(t.state) as DeviceState[]).map((option) => (
            <option key={option} value={option}>
              {t.devices.stateLabel(t.state[option])}
            </option>
          ))}
        </select>
        <select className="input filter" value={health} onChange={(event) => setHealth(event.target.value as HealthFilter)} aria-label={t.devices.columns[3]}>
          <option value="any">{t.devices.healthAny}</option>
          <option value="bad">{t.devices.healthBad}</option>
          <option value="ok">{t.devices.healthOk}</option>
          <option value="unknown">{t.devices.healthUnknown}</option>
        </select>
        <select className="input filter" value={guard} onChange={(event) => setGuard(event.target.value as GuardFilter)} aria-label={t.devices.guardAny}>
          <option value="any">{t.devices.guardAny}</option>
          <option value="missing">{t.devices.guardMissing(missing)}</option>
          <option value="on">{t.devices.guardOn}</option>
        </select>
        <input
          className="input search"
          style={{ marginLeft: 'auto', width: 220 }}
          placeholder={t.devices.search}
          aria-label={t.devices.search}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>

      <div className="card">
        {data && devices.length === 0 ? (
          <EmptyState
            title={t.devices.emptyTitle}
            hint={t.devices.emptyHint}
            action={
              <Link className="btn primary" to="/devices/new">
                {t.devices.enroll}
              </Link>
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="t">
              <thead>
                <tr>
                  {t.devices.columns.map((column) => (
                    <th key={column}>{column}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {!data && !error && <SkeletonRows columns={5} />}
                {data && shown.length === 0 && <NoMatchRow columns={5} title={t.devices.noMatch} onClear={clearFilters} />}
                {shown.map((device) => (
                  <tr key={device.id} className="link" onClick={() => navigate(devicePath(device.id))}>
                    <td>
                      <div className="row">
                        <span className="ic">
                          <KindIcon kind={device.kind} />
                        </span>
                        <div className="dn">
                          <b title={device.name}>
                            <Link to={devicePath(device.id)} onClick={(event) => event.stopPropagation()}>
                              {device.name}
                            </Link>
                          </b>
                          <span>{deviceSubtitle(device)}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      {device.person ? (
                        <div className="who">
                          <Avatar name={device.person.name} />
                          <div>
                            <b>{device.person.name}</b>
                            <span>{device.person.area ?? ''}</span>
                          </div>
                        </div>
                      ) : (
                        <span className="muted">{t.common.nobody}</span>
                      )}
                    </td>
                    <td>
                      <div className="pills">
                        <DevicePill device={device} />
                        {device.guardMissing && <GuardMissingPill />}
                      </div>
                    </td>
                    <td>
                      <HealthCell health={device.health} />
                    </td>
                    <td>
                      <Connection device={device} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
