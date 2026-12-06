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
import { cashMovement } from './chart-data'

export const plugin: Plugin = withRouteRoles(withImports({ manifest, aiTools, chartLoaders: { 'finance:cash-movement': { load: (actor, filters) => cashMovement(actor, filters) } }, routes, openapiPaths, pages, jobs }, imports, withTenantBatch), routeRoles)
validatePlugin(plugin)

export default plugin
