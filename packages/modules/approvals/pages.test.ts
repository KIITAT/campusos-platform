import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { PluginForm } from '@campusos/module-framework'
import { setRule } from './api'
import { paths } from './api/openapi'
import { pages } from './pages'
import plugin from './plugin'
import { specs } from './routes'
import { draftJournal, institution } from './test-support.test'

test('every page loads for the roles that see it, and every form posts to a real route', async () => {
  const c = await institution()
  await setRule(c.admin, { docType: 'journal', minAmount: '0', step1Kind: 'role', step1Approver: 'hod' })
  await draftJournal(c, c.clerk)
  assert.deepEqual(pages.map((p) => p.path), ['/', '/request', '/rules', '/delegations'])
  assert.ok(plugin.manifest.navEntries.length === 3)
  const forms: PluginForm[] = []
  for (const page of pages) {
    for (const actor of [c.admin, c.hod, c.clerk]) {
      if (!page.roles?.includes(actor.role)) continue
      const data = await page.load(actor, new Request(`http://college.test/m/approvals${page.path}`))
      for (const section of page.sections(data)) {
        if (section.kind === 'table') assert.ok(Array.isArray(data[section.rows]), section.rows)
        if (section.kind !== 'form') continue
        forms.push(section)
        assert.ok(specs.some((r) => r.path === section.path && r.method === 'POST' && r.body), section.path)
        assert.ok(paths['/api/v1/modules/approvals' + section.path]?.post)
        for (const f of section.fields) if (typeof f.options === 'string') assert.ok(Array.isArray(data[f.options]), f.options)
      }
    }
  }
  assert.ok(forms.some((f) => f.path === '/rules') && forms.some((f) => f.path === '/delegations'))
})

test('a request page shows the decision forms to someone who may decide it', async () => {
  const c = await institution()
  await setRule(c.admin, { docType: 'journal', minAmount: '0', step1Kind: 'role', step1Approver: 'hod' })
  await draftJournal(c, c.clerk)
  const list = pages[0]!
  const rows = (await list.load(c.hod, new Request('http://college.test/m/approvals')))['waiting'] as { requestId: string }[]
  assert.equal(rows.length, 1)
  const detail = pages[1]!
  const data = await detail.load(c.hod, new Request(`http://college.test/m/approvals/request?id=${rows[0]!.requestId}`))
  const forms = detail.sections(data).filter((s): s is PluginForm => s.kind === 'form')
  assert.deepEqual(forms.map((f) => f.title), ['Approve', 'Refuse'])
  const empty = await detail.load(c.clerk, new Request(`http://college.test/m/approvals/request?id=${rows[0]!.requestId}`))
  assert.equal(detail.sections(empty).filter((s) => s.kind === 'form').length, 0)
})
