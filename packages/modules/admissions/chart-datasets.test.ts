import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { registerChartDatasets } from '@campusos/module-framework/chart-datasets'
import { createDepartment, createProgram, createSection, createTerm } from '@campusos/module-academic/api'
import { college } from './test-support.test'
import { acceptApplication, addEnquiry, apply, decide } from './api'
import { plugin } from './plugin'

/** The admissions chart datasets (P2-27 b1.09, b1.12): current application states, the active pipeline and its flow. */

const day = (offset: number) => new Date(Date.now() + 330 * 60_000 + offset * 86_400_000).toISOString().slice(0, 10)
const range = { from: day(-1), to: day(1) }
const load = (id: string, actor: unknown, dateRange: unknown = range) => plugin.chartLoaders![id]!.load(actor as never, { dateRange } as never, new Date())

async function pipeline() {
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
  // 2 submitted, 1 offered, 1 accepted, 1 rejected, 1 withdrawn.
  await make(); await make()
  await decideOn(await make(), 'offer')
  const accepted = await make()
  await decideOn(accepted, 'offer')
  await acceptApplication(c.admin, { applicationId: accepted.id, sectionId: section.id })
  await decideOn(await make(), 'reject')
  const withdrawn = await make()
  await decideOn(withdrawn, 'offer')
  await decideOn(withdrawn, 'withdraw')
  return c
}

test('the three datasets register from a verified manifest and are shareable administrator aggregates', () => {
  const ds = registerChartDatasets(plugin, structuredClone(plugin.manifest))
  assert.deepEqual(ds.map((d) => d.id), ['admissions:status', 'admissions:pipeline', 'admissions:stage-flow'])
  assert.ok(ds.every((d) => d.shareable && d.scope === 'institution' && d.required.includes('dateRange') && d.roles.length === 2))
  assert.deepEqual(ds.map((d) => d.rowCap), [5, 3, 2])
})

test('status counts every state in order with zero buckets, over applications created in range', async () => {
  const c = await pipeline()
  assert.deepEqual((await load('admissions:status', c.admin)).rows, [['submitted', 2], ['offered', 1], ['accepted', 1], ['rejected', 1], ['withdrawn', 1]])
  const old = { from: '2020-01-01', to: '2020-01-31' }
  assert.deepEqual((await load('admissions:status', c.admin, old)).rows, [['submitted', 0], ['offered', 0], ['accepted', 0], ['rejected', 0], ['withdrawn', 0]])
})

test('the pipeline is cumulative and the flow edges follow the verified state machine; rejected and withdrawn have none', async () => {
  const c = await pipeline()
  assert.deepEqual((await load('admissions:pipeline', c.admin)).rows, [['Submitted', 4], ['Offered', 2], ['Accepted', 1]])
  assert.deepEqual((await load('admissions:stage-flow', c.admin)).rows, [['Submitted', 'Offered', 2], ['Offered', 'Accepted', 1]])
  const empty = await college()
  assert.deepEqual((await load('admissions:stage-flow', empty.admin)).rows, [])
  assert.deepEqual((await load('admissions:pipeline', empty.admin)).rows, [['Submitted', 0], ['Offered', 0], ['Accepted', 0]])
})

test('another tenant, faculty and a missing range are refused', async () => {
  const c = await pipeline()
  const other = await college()
  assert.deepEqual((await load('admissions:status', other.admin)).rows.map((r) => r[1]), [0, 0, 0, 0, 0])
  await assert.rejects(load('admissions:status', c.faculty), /not permitted/)
  await assert.rejects(plugin.chartLoaders!['admissions:status']!.load(c.admin as never, {}, new Date()), /date range/)
})
