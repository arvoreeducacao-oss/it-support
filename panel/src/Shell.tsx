import { useEffect } from 'react'
import { NavLink, Outlet } from 'react-router'
import { type Me, PASSKEY_REQUIRED_EVENT, useApi } from './api.ts'
import { GuardHost } from './components/guard.tsx'
import { ShellSkeleton } from './components/states.tsx'
import { Avatar, ErrorBar } from './components/ui.tsx'
import { t } from './i18n.ts'
import { PasskeyGate } from './pages/PasskeyGate.tsx'
import { setActionSigning } from './passkey.ts'
import { useTheme } from './theme.ts'

type Summary = { devices: number | null; inventory: number; people: number }

export function Shell() {
  const me = useApi<Me>('/api/me')
  const gated = !me.data || (me.data.passkey.required && !me.data.passkey.signedIn)
  const summary = useApi<Summary>(gated ? null : '/api/summary', 30_000)
  const reloadMe = me.reload
  const [theme, toggleTheme] = useTheme()
  useEffect(() => {
    const onRequired = () => void reloadMe()
    window.addEventListener(PASSKEY_REQUIRED_EVENT, onRequired)
    return () => window.removeEventListener(PASSKEY_REQUIRED_EVENT, onRequired)
  }, [reloadMe])
  if (!me.data)
    return me.error ? (
      <main className="main">
        <ErrorBar message={t.common.failed(me.error)} />
      </main>
    ) : (
      <ShellSkeleton />
    )
  setActionSigning(me.data.passkey.signedIn)
  if (gated) return <PasskeyGate me={me.data} refresh={() => void reloadMe()} />
  return (
    <div className="app">
      <aside className="side">
        <div className="brand">
          <span className="dot" />
          {t.brand}
          <small>{t.company}</small>
        </div>
        <nav aria-label={t.brand}>
          <NavLink to="/" end>
            {t.nav.overview}
          </NavLink>
          <NavLink to="/devices">
            {t.nav.devices} {summary.data?.devices != null && <span className="n">{summary.data.devices}</span>}
          </NavLink>
          <NavLink to="/inventory">
            {t.nav.inventory} {summary.data && <span className="n">{summary.data.inventory}</span>}
          </NavLink>
          <NavLink to="/people">
            {t.nav.people} {summary.data && <span className="n">{summary.data.people}</span>}
          </NavLink>
          <NavLink to="/log">{t.nav.log}</NavLink>
        </nav>
        <div className="grow" />
        <nav aria-label={t.nav.settings}>
          <NavLink to="/settings">
            {t.nav.settings}
          </NavLink>
        </nav>
        <button type="button" className="theme-toggle" onClick={toggleTheme} aria-label={theme === 'dark' ? t.theme.toLight : t.theme.toDark}>
          <ThemeIcon dark={theme === 'dark'} />
          <span>{theme === 'dark' ? t.theme.toLight : t.theme.toDark}</span>
        </button>
        {me.data && (
          <div className="me">
            <Avatar name={me.data.name} />
            <div>
              <b>{me.data.name}</b>
              <span>{me.data.admin ? t.settings.operators.admin : t.role}</span>
            </div>
          </div>
        )}
      </aside>
      <main className="main">
        <Outlet />
      </main>
      <GuardHost />
    </div>
  )
}

function ThemeIcon({ dark }: { dark: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dark ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
        </>
      ) : (
        <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z" />
      )}
    </svg>
  )
}
