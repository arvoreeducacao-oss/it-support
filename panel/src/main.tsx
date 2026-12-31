import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Navigate, RouterProvider, createBrowserRouter, useLocation } from 'react-router'
import { locale } from './config.ts'
import { t } from './i18n.ts'
import { legacyPath } from './legacy.ts'
import { Device } from './pages/Device.tsx'
import { Devices } from './pages/Devices.tsx'
import { Enroll } from './pages/Enroll.tsx'
import { Imported } from './pages/Imported.tsx'
import { Inventory } from './pages/Inventory.tsx'
import { InventoryImport } from './pages/InventoryImport.tsx'
import { Item } from './pages/Item.tsx'
import { ItemForm } from './pages/ItemForm.tsx'
import { Log } from './pages/Log.tsx'
import { Overview } from './pages/Overview.tsx'
import { People } from './pages/People.tsx'
import { Person } from './pages/Person.tsx'
import { Screen } from './pages/Screen.tsx'
import { Settings } from './pages/Settings.tsx'
import { Shell } from './Shell.tsx'
import { applyStoredTheme } from './theme.ts'
import './styles/base.css'
import './styles/pages.css'

document.documentElement.lang = locale
applyStoredTheme()
document.title = `${t.brand} · ${t.company}`

function Fallback() {
  const location = useLocation()
  const target = legacyPath(location.pathname, location.search)
  return target ? <Navigate to={target} replace /> : <Overview />
}

const router = createBrowserRouter([
  {
    element: <Shell />,
    children: [
      { index: true, element: <Overview /> },
      { path: 'devices', element: <Devices /> },
      { path: 'devices/new', element: <Enroll /> },
      { path: 'devices/:id', element: <Device /> },
      { path: 'devices/:id/screen', element: <Screen /> },
      { path: 'devices/node/:id', element: <Device /> },
      { path: 'inventory', element: <Inventory /> },
      { path: 'inventory/new', element: <ItemForm /> },
      { path: 'inventory/import', element: <InventoryImport /> },
      { path: 'inventory/imports/:id', element: <Imported /> },
      { path: 'inventory/:id', element: <Item /> },
      { path: 'inventory/:id/edit', element: <ItemForm /> },
      { path: 'people', element: <People /> },
      { path: 'people/:id', element: <Person /> },
      { path: 'log', element: <Log /> },
      { path: 'settings', element: <Settings /> },
      { path: 'settings/:tab', element: <Settings /> },
      { path: '*', element: <Fallback /> },
    ],
  },
])

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
)
