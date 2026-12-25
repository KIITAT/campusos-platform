import { validatePlugin, withRouteRoles, type Plugin } from '@campusos/module-framework'
import { manifest } from './manifest'
import { paths as openapiPaths } from './api/openapi'
import { jobs } from './jobs'
import { pages } from './pages'
import { routeRoles } from './route-roles'
import { routes } from './routes'

export const plugin: Plugin = withRouteRoles({ manifest, routes, openapiPaths, pages, jobs }, routeRoles)
validatePlugin(plugin)
export default plugin
