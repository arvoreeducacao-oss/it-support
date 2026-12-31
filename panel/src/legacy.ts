const PATHS: [RegExp, string][] = [
  [/^\/aparelhos\/novo(?=\/|$)/, '/devices/new'],
  [/^\/aparelhos\/(.+)\/tela$/, '/devices/$1/screen'],
  [/^\/aparelhos(?=\/|$)/, '/devices'],
  [/^\/inventario\/importacoes(?=\/|$)/, '/inventory/imports'],
  [/^\/inventario\/importar(?=\/|$)/, '/inventory/import'],
  [/^\/inventario\/novo(?=\/|$)/, '/inventory/new'],
  [/^\/inventario\/([^/]+)\/editar$/, '/inventory/$1/edit'],
  [/^\/inventario(?=\/|$)/, '/inventory'],
  [/^\/pessoas(?=\/|$)/, '/people'],
  [/^\/registro(?=\/|$)/, '/log'],
  [/^\/ajustes\/termo$/, '/settings/term'],
  [/^\/ajustes\/operadores$/, '/settings/operators'],
  [/^\/ajustes\/regras$/, '/settings/rules'],
  [/^\/ajustes(?=\/|$)/, '/settings'],
]

const PARAMS: Record<string, string> = { pessoa: 'person', aparelho: 'device', tipo: 'kind', ver: 'view', teste: 'test' }

export function legacyPath(pathname: string, search = ''): string | null {
  const match = PATHS.find(([pattern]) => pattern.test(pathname))
  if (!match) return null
  const params = new URLSearchParams(search)
  const renamed = new URLSearchParams()
  for (const [key, value] of params) renamed.append(PARAMS[key] ?? key, value)
  const query = renamed.toString()
  return `${pathname.replace(match[0], match[1])}${query ? `?${query}` : ''}`
}
