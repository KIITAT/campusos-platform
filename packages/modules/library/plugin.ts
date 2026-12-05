import { validatePlugin, withRouteRoles, withImports, type Plugin } from '@campusos/module-framework'
import { routeRoles } from './route-roles'
import { withTenantBatch } from '@campusos/db'
import { manifest } from './manifest'
import { projectors as aiTools } from './ai-tools'
import { paths as openapiPaths } from './api/openapi'
import { routes } from './routes'
import { pages } from './pages'
import { imports } from './imports'
import { jobs } from './jobs'
import { circulation } from './chart-data'
import type { Actor } from './api'

/**
 * The single entry point the host imports after installing this package.
 *
 * Validated at module scope, so a plugin that declares something the host
 * cannot honour -- a route outside its own base path, a duplicate, an
 * apiBasePath that does not match its id -- fails on load rather than on the
 * first request in a corridor.
 */
export const plugin: Plugin = withRouteRoles(withImports({
  manifest, aiTools,
  chartLoaders: { 'library:circulation': { load: (actor, filters) => circulation(actor as Actor, filters) } },
  routes, openapiPaths, pages, jobs,
}, imports, withTenantBatch), routeRoles)
validatePlugin(plugin)

export default plugin
