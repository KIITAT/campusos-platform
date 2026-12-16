import { validatePlugin, withImports, withRouteRoles, type Plugin } from '@campusos/module-framework'
import { withTenantBatch } from '@campusos/db'
import { imports } from './imports'
import { routeRoles } from './route-roles'
import { manifest } from './manifest'
import { paths as openapiPaths } from './api/openapi'
import { routes } from './routes'
import { pages } from './pages'

/** The single entry point the host imports after installing this package. */
export const plugin: Plugin = withRouteRoles(withImports({ manifest, routes, openapiPaths, pages }, imports, withTenantBatch), routeRoles)
validatePlugin(plugin)

export default plugin
