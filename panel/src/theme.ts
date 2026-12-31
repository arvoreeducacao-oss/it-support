import { useEffect, useState } from 'react'

export type Theme = 'light' | 'dark'

const KEY = 'panel-theme'
const media = () => window.matchMedia('(prefers-color-scheme: dark)')

function stored(): Theme | null {
  try {
    const value = localStorage.getItem(KEY)
    return value === 'light' || value === 'dark' ? value : null
  } catch {
    return null
  }
}

export function applyStoredTheme(): void {
  const theme = stored()
  if (theme) document.documentElement.dataset.theme = theme
}

export function useTheme(): [Theme, () => void] {
  const [system, setSystem] = useState<Theme>(() => (media().matches ? 'dark' : 'light'))
  const [chosen, setChosen] = useState<Theme | null>(stored)
  useEffect(() => {
    const query = media()
    const onChange = () => setSystem(query.matches ? 'dark' : 'light')
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  const theme = chosen ?? system
  const toggle = () => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark'
    try {
      if (next === system) localStorage.removeItem(KEY)
      else localStorage.setItem(KEY, next)
    } catch {}
    if (next === system) delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = next
    setChosen(next === system ? null : next)
  }
  return [theme, toggle]
}
