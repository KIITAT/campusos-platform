import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'
import { createDepartment, createProgram, createSection, createTerm } from '@campusos/module-academic/api'
import { college } from './test-support.test'
import { acceptApplication, addEnquiry, apply, decide } from './api'
import { readLandingChart } from './landing-chart'
import { pages } from './pages'

/** The Enquiries landing chart (P2-27a step 8): application statuses over the last 90 IST days. Counts only. */

async function intake() {
  const c = await college()
  const dept = await createDepartment(c.admin, { code: 'SCI', name: 'Science' })
  const bsc = await createProgram(c.admin, { departmentId: dept.id, code: 'BSC', name: 'Science', level: 'undergraduate', durationTerms: 6 })
  const term = await createTerm(c.admin, { code: '2026', name: '2026 intake', startsOn: '2026-07-01', endsOn: '2027-06-30' })
  const section = await createSection(c.admin, { programId: bsc.id, label: 'A', admissionYear: 2026 })
  const make = async () => {
    const enquiry = await addEnquiry(c.admin, { name: 'Asha Rao', email: `asha.${randomUUID().slice(0, 8)}@example.test` })
    return apply(c.admin, { enquiryId: enquiry.id, programId: bsc.id, termId: term.id })
  }
  const decideOn = (a: { id: string }, decision: string) => decide(c.admin, { applicationId: a.id, decision, reason: 'Decided in the test' })
  for (let i = 0; i < 2; i++) {
    const a = await make()
    await decideOn(a, 'offer')
    await acceptApplication(c.admin, { applicationId: a.id, sectionId: section.id })
  }
  const w = await make()
  await decideOn(w, 'offer')
  await decideOn(w, 'withdraw')
  const old = await make()
  await authDb.execute(sql`update admissions_applications set created_at = now() - interval '100 days' where id = ${old.id}::uuid`)
  return c
}

test('two accepted and one withdrawn, in order with zero buckets; an application older than 90 days is absent', async () => {
  const c = await intake()
  assert.deepEqual(await readLandingChart(c.admin), [
    { status: 'submitted', applications: 0 }, { status: 'offered', applications: 0 }, { status: 'accepted', applications: 2 },
    { status: 'rejected', applications: 0 }, { status: 'withdrawn', applications: 1 },
  ])
  const other = await college()
  assert.deepEqual((await readLandingChart(other.admin)).map((r) => r.applications), [0, 0, 0, 0, 0])
})

test('faculty and a student are refused', async () => {
  const c = await college()
  await assert.rejects(readLandingChart(c.faculty), { status: 403 })
  await assert.rejects(readLandingChart(c.student), { status: 403 })
})

test('the page loads the chart only when asked and draws it only with its key', async () => {
  const c = await college()
  const page = pages.find((p) => p.path === '/')!
  const req = new Request('http://x/')
  assert.deepEqual(await page.loadChartBlocks!(c.admin as never, req, []), {})
  assert.deepEqual(Object.keys(await page.loadChartBlocks!(c.admin as never, req, ['applications-by-status'])), ['p227_applications_by_status'])
  const chart = (d: Record<string, unknown>) => page.sections({ enquiries: [], ...d }).find((s) => s.kind === 'chart')
  assert.equal(chart({}), undefined)
  assert.deepEqual(chart({ p227_applications_by_status: [] }), { kind: 'chart', id: 'applications-by-status', title: 'Application statuses in the last 90 days', type: 'bar', rows: 'p227_applications_by_status',
    x: 'status', unit: 'number', series: [{ key: 'applications', label: 'Applications' }], empty: 'No data for these filters.' })
})
