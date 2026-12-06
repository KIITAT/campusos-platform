import { validatePlugin, withRouteRoles, type Plugin } from '@campusos/module-framework'
import { manifest } from './manifest'
import { pages } from './pages'

/** No module API route and no alternate write path: saved charts live behind the web host's /api/v1/charts. */
export const plugin: Plugin = withRouteRoles({ manifest, routes: [], openapiPaths: {}, pages }, {})
validatePlugin(plugin)

export default plugin
