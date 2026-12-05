import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CHART_ROLES } from '@campusos/module-framework/chart-datasets'
import { manifest } from './manifest'
import { manifest as viaIndex } from './index'

test('the Charts manifest is an optional, dependency-free module at 0.1.0 for the chart roles', () => {
  assert.equal(manifest.id, 'charts')
  assert.equal(manifest.name, 'Charts')
  assert.equal(manifest.version, '0.1.0')
  assert.equal(manifest.alwaysEnabled, false)
  assert.deepEqual(manifest.dependsOn, [])
  assert.deepEqual([...manifest.rolesWithAccess], [...CHART_ROLES])
  assert.deepEqual(manifest.pricing, { model: 'not_priced_yet', priceINR: null })
  assert.equal(manifest.routeRoles, true)
  assert.equal(manifest.apiBasePath, '/api/v1/modules/charts')
  assert.deepEqual(manifest.navEntries, [{ label: 'Charts', href: '/m/charts', roles: [...CHART_ROLES] }])
  assert.equal(viaIndex, manifest)
})
