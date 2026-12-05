import { validatePlugin, withRouteRoles, withImports, type Plugin } from '@campusos/module-framework'
import { routeRoles } from './route-roles'
import { withTenantBatch } from '@campusos/db'
import { manifest } from './manifest'
import { paths as openapiPaths } from './api/openapi'
import { routes } from './routes'
import { pages } from './pages'
import { imports } from './imports'
import { pipeline, stageFlow, status } from './chart-data'
import type { Actor } from './api/core'

export const plugin: Plugin = withRouteRoles(withImports({
  manifest,
  chartLoaders: {
    'admissions:status': { load: (actor, filters) => status(actor as Actor, filters) },
    'admissions:pipeline': { load: (actor, filters) => pipeline(actor as Actor, filters) },
    'admissions:stage-flow': { load: (actor, filters) => stageFlow(actor as Actor, filters) },
  },
  routes, openapiPaths, pages,
}, imports, withTenantBatch), routeRoles)
validatePlugin(plugin)
export default plugin
