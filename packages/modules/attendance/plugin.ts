import { validatePlugin, withRouteRoles, type Plugin } from '@campusos/module-framework'
import { routeRoles } from './route-roles'
import { manifest } from './manifest'
import { projectors as aiTools } from './ai-tools'
import { paths as openapiPaths } from './api/openapi'
import { routes } from './routes'
import { pages } from './pages'
import { canChart, sessionsByDay } from './chart-data'
import type { Actor } from './api'

/**
 * The single entry point the host imports after installing this package.
 *
 * Validated at module scope, so a plugin that declares something the host
 * cannot honour -- a route outside its own base path, a duplicate, an
 * apiBasePath that does not match its id -- fails on load rather than on the
 * first request in a corridor.
 */
export const plugin: Plugin = withRouteRoles({
  manifest, aiTools,
  chartLoaders: { 'attendance:sessions-by-day': { load: (actor, filters) => sessionsByDay(actor as Actor, filters), canLoad: (actor) => canChart(actor as Actor) } },
  routes, openapiPaths, pages,
}, routeRoles)
validatePlugin(plugin)

export default plugin
