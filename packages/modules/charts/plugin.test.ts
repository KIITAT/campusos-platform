import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CHART_ROLES } from '@campusos/module-framework/chart-datasets'
import { pagesFor } from '@campusos/module-framework'
import { plugin } from './plugin'

test('the plugin validates with no API routes, and a fresh install is optional and disabled by default', () => {
  assert.equal(plugin.manifest.alwaysEnabled, false)
  assert.deepEqual(plugin.routes, [])
  assert.deepEqual(plugin.openapiPaths, {})
})

test('the root page is the only menu entry and carries the constant builder shortcut; /view is unlisted', () => {
  const [root, view] = [plugin.pages!.find((p) => p.path === '/')!, plugin.pages!.find((p) => p.path === '/view')!]
  assert.deepEqual([...root.roles], [...CHART_ROLES])
  assert.deepEqual([...view.roles], [...CHART_ROLES])
  assert.equal(root.menu, 'Charts')
  assert.equal(view.menu, undefined)
  assert.deepEqual(pagesFor(plugin.pages!, 'faculty').map((p) => p.path), ['/'])
  assert.deepEqual(pagesFor(plugin.pages!, 'student').map((p) => p.path), [])
  const sections = root.sections({})
  const shortcut = sections.flatMap((s) => (s.kind === 'shortcuts' ? s.items : [])).find((i) => i.label === 'Open chart builder')
  assert.equal(shortcut?.href, '/charts')
})
