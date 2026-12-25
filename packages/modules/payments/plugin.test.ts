import { test } from 'node:test'
import assert from 'node:assert/strict'
import plugin from './plugin'

test('the module is off until an institution is given it, and b1 gives it no route, page, menu or job', () => {
  const m = plugin.manifest
  assert.deepEqual([m.id, m.alwaysEnabled, m.routeRoles, m.apiBasePath], ['payments', false, true, '/api/v1/modules/payments'])
  assert.deepEqual(m.dependsOn, ['finance', 'notices'])
  assert.deepEqual(m.softDependsOn, ['academic', 'fees', 'parents'])
  assert.deepEqual(m.rolesWithAccess, ['super_admin', 'institution_admin', 'accounts_staff', 'student', 'parent'])
  assert.deepEqual([m.navEntries, plugin.routes, plugin.pages ?? [], plugin.jobs ?? []], [[], [], [], []])
})
