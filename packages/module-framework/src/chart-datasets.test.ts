import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateChartDatasets, type ChartDataset } from './chart-datasets'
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
