import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isChartView } from './chart-datasets'
import type { ChartViewData, PluginChartView, PluginSection } from './pages'

const view: ChartViewData = {
  v: 1, title: 'Cash', institution: 'College', filters: [{ label: 'Range', value: '1 Nov 2026 to 30 Nov 2026' }], generatedAt: '2026-11-30T05:00:00.000Z',
  columns: [{ key: 'month', label: 'Month', unit: 'month' }, { key: 'inPaise', label: 'In', unit: 'paise' }],
  rows: [['2026-11', 1000]], svgDataUrl: null, summary: null, notice: null, animate: false,
}

test('a chart-view section is tagged and carries one bounded view string', () => {
  const section: PluginChartView = { kind: 'chart-view', title: 'Cash', view: 'charts__00000000-0000-4000-8000-000000000000' }
  const asSection: PluginSection = section
  assert.equal(asSection.kind, 'chart-view')
  assert.equal(isChartView(asSection), true)
  assert.equal(isChartView({ kind: 'note', text: 'x' }), false)
})

test('the wire view has exactly the declared keys', () => {
  assert.deepEqual(Object.keys(view).sort(), ['animate', 'columns', 'filters', 'generatedAt', 'institution', 'notice', 'rows', 'summary', 'svgDataUrl', 'title', 'v'])
})
