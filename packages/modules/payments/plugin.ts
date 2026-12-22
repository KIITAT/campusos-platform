import { validatePlugin, type Plugin } from '@campusos/module-framework'
import { manifest } from './manifest'

export const plugin: Plugin = { manifest, routes: [], openapiPaths: {} }
validatePlugin(plugin)

export default plugin
