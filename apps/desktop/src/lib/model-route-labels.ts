import type { ModelOptionProvider } from '@hermes/shared'

import type { ModelFamily } from '@/store/model-visibility'

import { catalogProviderMatches } from './model-options'
import { modelDisplayParts } from './model-status-label'
import { capitalize } from './text'

export interface CatalogRow {
  family: ModelFamily
  provider: ModelOptionProvider
}

export interface RouteCatalog {
  provider: ModelOptionProvider
  bareFamilies: ReadonlySet<string>
}

function familyName(id: string): string {
  return id.split(/[-_.:]/, 1)[0]
}

/** A display hint, never a credential or billing claim. Keep the whole namespace:
 *  two relays can expose the same nested vendor/model. A bare id has only its
 *  family to identify it (the normal pretty-printer drops e.g. `claude-`). */
export function routeLabel(route: RouteCatalog | undefined, id: string): string | undefined {
  if (!route) {
    return undefined
  }

  const slash = id.lastIndexOf('/')
  const namespace = id.slice(0, Math.max(0, slash))
  const family = familyName(id.slice(slash + 1))

  if (!namespace) {
    const display = modelDisplayParts(id).name.split(/[- .]/, 1)[0]

    return display.toLowerCase() === family.toLowerCase() ? display : capitalize(family)
  }

  // The formatter can drop a bare family prefix (claude-opus-8 vs claude/opus-8).
  const key = namespace.toLowerCase()

  return key === family.toLowerCase() || route.bareFamilies.has(key) ? `${namespace}/` : capitalize(namespace)
}

/** Index the full catalog, not the current query or visibility shortlist. A
 *  shared URL alone is NOT permission to combine separate accounts. Only join
 *  an explicitly named "X via Y" view whose ids actually carry the X prefix. */
export function routeCatalogs(
  providers: readonly ModelOptionProvider[],
  current: { model: string; provider: string }
): Map<string, RouteCatalog> {
  const routes = new Map<string, RouteCatalog>()
  const custom = providers
    .filter(p => p.is_user_defined && !p.plan_usage && !p.featured_models?.length)
    .map(provider => {
      // Account for the row groupModels can pin, without advertising it as a catalog model.
      const ids = provider.models ?? []
      const models =
        current.model && catalogProviderMatches(provider, current.provider) && !ids.includes(current.model)
          ? [...ids, current.model]
          : ids
      const bareFamilies = new Set(models.filter(id => !id.includes('/')).map(id => familyName(id).toLowerCase()))

      return { bareFamilies, models, provider }
    })

  for (const source of custom) {
    const { models, provider } = source
    const paths = new Set(models.map(id => id.slice(0, id.lastIndexOf('/') + 1)))

    if (paths.size > 1) {
      routes.set(provider.slug, source)
    }

    const view = /^([^/]+) via (.+)$/i.exec(provider.name)

    if (!view || !provider.api_url || !provider.models?.length) {
      continue
    }

    const prefix = `${view[1].toLowerCase()}/`

    if (!models.every(id => id.toLowerCase().startsWith(prefix))) {
      continue
    }

    const parents = custom.filter(
      ({ provider: p }) => p !== provider && p.api_url === provider.api_url && p.name === view[2]
    )
    const views = custom.filter(
      ({ provider: p }) => p.api_url === provider.api_url && p.name.toLowerCase() === provider.name.toLowerCase()
    )

    if (parents.length !== 1 || views.length !== 1) {
      continue
    }

    const [parent] = parents

    // A duplicated namespace could be a different account. Keep its header.
    if (parent.models.some(id => id.toLowerCase().startsWith(prefix))) {
      continue
    }

    // Only the parent can contribute bare families: every child id has its prefix.
    routes.set(parent.provider.slug, parent)
    routes.set(provider.slug, parent)
  }

  return routes
}

const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** Sort the visible rows only. A model's version is numeric, not a decimal:
 *  5.10 precedes 5.9. Tags (including a fast-only variant) stay with the name. */
function byModelVersion(rows: CatalogRow[]): CatalogRow[] {
  const keys = rows.map(row => {
    const { id } = row.family
    const { name } = modelDisplayParts(id)
    const version = /[0-9]+(?:[.][0-9]+)*/.exec(name)
    const stem = version ? name.slice(0, version.index) : name

    return { id, name, row, stem, version: version?.[0] ?? '' }
  })

  return keys
    .sort((a, b) =>
      natural.compare(a.stem, b.stem) ||
      natural.compare(b.version, a.version) ||
      natural.compare(a.name, b.name) ||
      Number(a.id.includes('/')) - Number(b.id.includes('/')) ||
      natural.compare(a.id, b.id)
    )
    .map(key => key.row)
}

export type RouteOrder = 'ranked' | 'scoped' | 'paired'

/** Group only after each provider has resolved its own visibility, variants and
 *  favorites. Owners on the rows never change, including for keyboard picks. */
export function groupCatalogRows(
  rows: CatalogRow[],
  routes: ReadonlyMap<string, RouteCatalog>,
  order: RouteOrder
) {
  const groups = new Map<string, { provider: ModelOptionProvider; rows: CatalogRow[] }>()

  for (const row of rows) {
    const provider = order === 'paired' ? routes.get(row.provider.slug)?.provider ?? row.provider : row.provider
    const group = groups.get(provider.slug) ?? { provider, rows: [] as CatalogRow[] }

    group.rows.push(row)
    groups.set(provider.slug, group)
  }

  for (const group of groups.values()) {
    if (order !== 'ranked' && routes.has(group.provider.slug)) {
      group.rows = byModelVersion(group.rows)
    }
  }

  return [...groups.values()]
}
