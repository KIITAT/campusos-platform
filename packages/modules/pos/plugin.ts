import { validatePlugin, withRouteRoles, type Plugin } from '@campusos/module-framework'
import { receiptMailer, type ReceiptMailer } from './api/receipt-email'
import { tablePublic, type TablePublic } from './api/table-orders'
import { manifest } from './manifest'
import { paths as openapiPaths } from './api/openapi'
import { jobs } from './jobs'
import { pages } from './pages'
import { routeRoles } from './route-roles'
import { routes } from './routes'

export type PosPlugin = Plugin & { readonly receiptMailer: ReceiptMailer; readonly tablePublic: TablePublic }

const base = withRouteRoles({ manifest, routes, openapiPaths, pages, jobs }, routeRoles)
export const plugin: PosPlugin = Object.freeze({ ...base, receiptMailer, tablePublic })
validatePlugin(plugin)
export default plugin
