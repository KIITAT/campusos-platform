import { validatePlugin, withRouteRoles, type Plugin } from '@campusos/module-framework'
import { receiptMailer, type ReceiptMailer } from './api/receipt-email'
import { manifest } from './manifest'
import { paths as openapiPaths } from './api/openapi'
import { jobs } from './jobs'
import { pages } from './pages'
import { routeRoles } from './route-roles'
import { routes } from './routes'

export type PosPlugin = Plugin & { readonly receiptMailer: ReceiptMailer }

const base = withRouteRoles({ manifest, routes, openapiPaths, pages, jobs }, routeRoles)
export const plugin: PosPlugin = Object.freeze({ ...base, receiptMailer })
validatePlugin(plugin)
export default plugin
