import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerChartDatasets, validateChartDatasets, type ChartDataset } from './chart-datasets'
import { validatePlugin } from './plugin'
import type { Plugin } from './plugin'

export const good: ChartDataset = {
  id: 'demo:cash', version: 1, label: 'Cash movement', roles: ['accounts_staff', 'institution_admin'], scope: 'institution', shareable: true,
  fields: [
    { key: 'month', label: 'Month', unit: 'month', kind: 'dimension' },
    { key: 'inPaise', label: 'In', unit: 'paise', kind: 'measure', additive: true, nonNegative: true },
    { key: 'outPaise', label: 'Out', unit: 'paise', kind: 'measure', additive: true, nonNegative: true },
  ],
  filters: ['dateRange'], required: ['dateRange'], rowCap: 13, anchor: '/trial-balance', ordered: 'month',
}

export const plugin = (datasets: unknown, extra: Partial<Plugin> = {}): Plugin => ({
  manifest: { id: 'demo', name: 'Demo', description: '', version: '1.0.0', alwaysEnabled: false, dependsOn: [], pricing: { model: 'included_in_base', priceINR: null }, rolesWithAccess: ['accounts_staff', 'institution_admin'], navEntries: [], apiBasePath: '/api/v1/modules/demo', routeRoles: true, chartDatasets: datasets as readonly ChartDataset[] },
  routes: [{ method: 'GET', path: '/trial-balance', roles: ['accounts_staff', 'institution_admin'], handler: async () => new Response('') }],
  openapiPaths: {}, chartLoaders: { 'demo:cash': { load: async () => ({ rows: [], complete: true }) } },
  ...extra,
} as unknown as Plugin)

const bad = (patch: object | ((d: ChartDataset) => unknown)) =>
  plugin([typeof patch === 'function' ? patch(good) : { ...good, ...patch }])

test('a well formed descriptor passes, and a plugin with none is untouched', () => {
  assert.doesNotThrow(() => validateChartDatasets(plugin([good])))
  const old = plugin(undefined)
  delete (old as unknown as Record<string, unknown>).chartLoaders
  assert.doesNotThrow(() => validateChartDatasets(old))
})

test('duplicate datasets, duplicate or prototype field keys are refused', () => {
  assert.throws(() => validateChartDatasets(plugin([good, good])), /invalid chartDatasets/)
  assert.throws(() => validateChartDatasets(bad(d => ({ fields: [...d.fields, d.fields[1]] }))), /invalid chartDatasets/)
  assert.throws(() => validateChartDatasets(bad(d => ({ fields: [...d.fields, { key: 'constructor', label: 'x', unit: 'count', kind: 'measure' }] }))), /invalid chartDatasets/)
})

test('unsupported shapes are refused', () => {
  for (const patch of [
    { ordered: 'nope' }, { ordered: 'inPaise' }, { pairs: [['inPaise', 'inPaise']] }, { pairs: [['inPaise', 'month']] },
    { edges: ['month', 'month', 'inPaise'] }, { hierarchy: ['month', 'month'] }, { stages: 'inPaise' },
    { filters: ['dateRange', 'dateRange'] }, { required: ['year'] }, { filters: ['bogus'], required: [] },
    { unit: 'x' }, { toolId: 'other_tool' },
  ]) assert.throws(() => validateChartDatasets(bad(patch)), /invalid chartDatasets/, JSON.stringify(patch))
})

test('oversize caps, bad ids and unsafe scope are refused', () => {
  const many = Array.from({ length: 13 }, (_, i) => ({ key: `f${i}`, label: 'f', unit: 'count', kind: 'measure' }))
  for (const patch of [
    { rowCap: 367 }, { rowCap: 0 }, { maxRangeDays: 30 }, { fields: many }, { id: 'demo' }, { id: 'other:cash' }, { id: 'demo:Cash' }, { version: 2 },
    { label: '' }, { roles: [] }, { roles: ['student'] }, { scope: 'assigned', shareable: true }, { scope: 'self' }, { anchor: 'trial-balance' },
    { extra: 1 },
  ]) assert.throws(() => validateChartDatasets(bad(patch)), /invalid chartDatasets/, JSON.stringify(patch))
  const care = plugin([{ ...good, id: 'care:cash' }]); care.manifest.id = 'care'
  assert.throws(() => validateChartDatasets(care), /invalid chartDatasets/)
})

test('loaders must match the declarations one to one', () => {
  assert.throws(() => validateChartDatasets(plugin([good], { chartLoaders: {} })), /invalid chartDatasets/)
  assert.throws(() => validateChartDatasets(plugin([good], { chartLoaders: undefined })), /invalid chartDatasets/)
  const orphan = { 'demo:cash': { load: async () => ({ rows: [], complete: true }) }, 'demo:extra': { load: async () => ({ rows: [], complete: true }) } }
  assert.throws(() => validateChartDatasets(plugin([good], { chartLoaders: orphan })), /invalid chartDatasets/)
  assert.throws(() => validateChartDatasets(plugin([good], { chartLoaders: { 'demo:cash': { load: 'x' as never } } })), /invalid chartDatasets/)
  assert.throws(() => validateChartDatasets(plugin(undefined, { chartLoaders: orphan })), /invalid chartDatasets/)
})

test('the anchor must be one physical non-raw GET route open to every dataset role', () => {
  const route = (patch: object) => [{ method: 'GET', path: '/trial-balance', roles: ['accounts_staff', 'institution_admin'], handler: async () => new Response(''), ...patch }]
  for (const routes of [[], route({ roles: ['accounts_staff'] }), route({ method: 'POST' }), route({ raw: true }), [...route({}), ...route({})]]) {
    assert.throws(() => validateChartDatasets(plugin([good], { routes: routes as never })), /invalid chartDatasets/)
  }
  const p = plugin([good]); p.manifest.rolesWithAccess = ['accounts_staff']
  assert.throws(() => validateChartDatasets(p), /invalid chartDatasets/)
})

test('a tool descriptor names a same-module tool with the same route and projected fields, and has no loader', () => {
  const tool = { id: 'demo_period', module: 'demo', paths: ['/trial-balance'], roles: ['accounts_staff', 'institution_admin'],
    columns: good.fields.map(f => ({ key: f.key, label: f.label, unit: f.unit })) }
  const withTool = (patch: object = {}, d: object = {}) => {
    const p = plugin([{ ...good, toolId: 'finance_period', ...d }], { chartLoaders: {} })
    p.manifest.aiTools = [{ ...tool, id: 'finance_period', ...patch }] as never
    return p
  }
  assert.doesNotThrow(() => validateChartDatasets(withTool()))
  assert.throws(() => validateChartDatasets(withTool({ paths: ['/other'] })), /invalid chartDatasets/)
  assert.throws(() => validateChartDatasets(withTool({ columns: [] })), /invalid chartDatasets/)
  assert.throws(() => validateChartDatasets(withTool({ module: 'x' })), /invalid chartDatasets/)
  assert.throws(() => validateChartDatasets(plugin([{ ...good, toolId: 'finance_period' }])), /invalid chartDatasets/)
})

test('an assigned dataset needs canLoad', () => {
  const d = { ...good, scope: 'assigned', shareable: false }
  assert.throws(() => validateChartDatasets(plugin([d])), /invalid chartDatasets/)
  const entry = { load: async () => ({ rows: [], complete: true }), canLoad: async () => true }
  assert.doesNotThrow(() => validateChartDatasets(plugin([d], { chartLoaders: { 'demo:cash': entry } })))
})

test('validatePlugin runs the chart checks', () => {
  assert.throws(() => validatePlugin(plugin([good], { chartLoaders: {} })), /invalid chartDatasets/)
})

test('only a signed, identical declaration registers', () => {
  const p = plugin([good])
  assert.deepEqual(registerChartDatasets(p, null), [])
  assert.deepEqual(registerChartDatasets(p, JSON.parse(JSON.stringify(p.manifest)) as never).map(d => d.id), ['demo:cash'])
  const other = JSON.parse(JSON.stringify(p.manifest))
  other.chartDatasets[0].rowCap = 12
  assert.throws(() => registerChartDatasets(p, other), /invalid chartDatasets/)
  assert.throws(() => registerChartDatasets(p, { ...p.manifest, version: '2.0.0' } as never), /invalid chartDatasets/)
  const dropped = JSON.parse(JSON.stringify(p.manifest)); delete dropped.chartDatasets
  assert.throws(() => registerChartDatasets(p, dropped), /invalid chartDatasets/)
})
