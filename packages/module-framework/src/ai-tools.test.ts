import assert from 'node:assert/strict'
import { test } from 'node:test'
import { authorizeRoute, validatePlugin, type Plugin } from './plugin'
import type { ToolDef } from './ai-tools'

const tool: ToolDef = {
  id: 'library_count', module: 'library', description: 'Count people inside.',
  paths: ['/occupancy'], roles: ['library_staff'], params: {}, required: [],
  columns: [{ key: 'inside', label: 'Inside', unit: 'count' }], operations: ['rows'],
  categories: ['library'], keywords: ['inside'], scope: 'institution',
}
function fixture(): Plugin {
  return {
    manifest: {
      id: 'library', name: 'Library', description: '', version: '1.0.0', alwaysEnabled: false,
      dependsOn: [], pricing: { model: 'included_in_base', priceINR: null }, navEntries: [],
      rolesWithAccess: ['library_staff'], routeRoles: true, apiBasePath: '/api/v1/modules/library',
      aiTools: [tool],
    },
    routes: [{ method: 'GET', path: '/occupancy', roles: ['library_staff'], handler: async () => ({ inside: 1 }) }],
    aiTools: { library_count: () => ({ rows: [[1]], complete: true }) }, openapiPaths: {},
  }
}

test('legacy plugins keep route authorization and register zero tools', async () => {
  const plugin = fixture()
  delete plugin.manifest.aiTools
  delete plugin.aiTools
  validatePlugin(plugin)
  assert.equal(authorizeRoute(plugin.manifest, plugin.routes[0]!, 'student'), 'deny')
  const { registerAiTools } = await import('@campusos/module-framework/ai-tools')
  assert.deepEqual(registerAiTools(plugin, plugin.manifest), [])
})

test('every source must be an explicitly role-gated plain GET', () => {
  validatePlugin(fixture())
  for (const mutate of [
    (p: Plugin) => { p.routes[0]!.method = 'POST' },
    (p: Plugin) => { p.routes[0]!.raw = true },
    (p: Plugin) => { p.routes[0]!.roles = ['faculty'] },
    (p: Plugin) => { delete p.manifest.routeRoles },
    (p: Plugin) => { delete p.aiTools },
  ]) {
    const p = fixture()
    mutate(p)
    assert.throws(() => validatePlugin(p), /aiTools/)
  }
})

test('tool descriptors reject duplicates, unsafe paths and undeclared fields', () => {
  for (const defs of [
    [tool, tool], [{ ...tool, paths: ['/../occupancy'] }], [{ ...tool, module: 'fees' }],
    [{ ...tool, method: 'POST' }], [{ ...tool, required: ['studentId'] }],
    [{ ...tool, columns: [...tool.columns, ...tool.columns] }],
    [{ ...tool, statementTimeoutMs: 10000 }], [{ ...tool, keywords: ['Inside'] }],
  ]) {
    const p = fixture()
    p.manifest.aiTools = defs as ToolDef[]
    assert.throws(() => validatePlugin(p), /aiTools/)
  }
})

test('registration binds the loaded definitions to the verified manifest', async () => {
  const { registerAiTools } = await import('@campusos/module-framework/ai-tools')
  const p = fixture()
  assert.deepEqual(registerAiTools(p, structuredClone(p.manifest)), [tool])
  assert.deepEqual(registerAiTools(p, null), [])
  const reordered = Object.fromEntries(Object.entries(tool).reverse()) as ToolDef
  assert.deepEqual(registerAiTools(p, { ...p.manifest, aiTools: [reordered] }), [tool])
  assert.throws(() => registerAiTools(p, { ...p.manifest, aiTools: [{ ...tool, keywords: ['other'] }] }), /aiTools/)
  assert.throws(() => registerAiTools(p, { ...p.manifest, version: '2.0.0' }), /aiTools/)
})
