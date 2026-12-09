import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { addCopies, createTitle, type Actor } from './api'
import { readLandingChart } from './landing-chart'
import { pages } from './pages'

/** The Desk landing chart (P2-27a step 6): loans issued and returned per IST ISO week, eight weeks including this one. */

const SLUG = 'lib-landing'
const OTHER = 'lib-landing-other'
let inst = ''
let other = ''
const ids = { desk: '', adm: '', stu: '', borrower: '', obor: '' }
const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@libl.test`, role, institutionId: inst })
const NOW = new Date('2026-11-30T05:00:00Z') // Monday 30 Nov, IST

async function loan(tenant: string, borrower: string, issued: string, returned: string | null) {
  const [row] = (await authDb.execute(sql`select id from library_copies where institution_id = ${tenant}::uuid and id not in (select copy_id from library_loans) limit 1`)).rows as { id: string }[]
  await authDb.execute(sql`insert into library_loans (institution_id, copy_id, borrower_id, issued_at, due_on, returned_at)
    values (${tenant}::uuid, ${row!.id}::uuid, ${borrower}, ${issued}::timestamptz, ${issued}::timestamptz + interval '14 days', ${returned}::timestamptz)`)
}

before(async () => {
  const rows = await authDb.insert(institutions).values([
    { slug: SLUG, name: 'Landing Library', allowedEmailDomains: ['libl.test'] },
    { slug: OTHER, name: 'Other Library', allowedEmailDomains: ['liblother.test'] },
  ]).returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id
  const people = await authDb.insert(users).values([
    { email: 'desk@libl.test', institutionId: inst, role: 'library_staff', name: 'Desk' },
    { email: 'adm@libl.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'stu@libl.test', institutionId: inst, role: 'student', name: 'Student' },
    { email: 'b@libl.test', institutionId: inst, role: 'student', name: 'Borrower' },
    { email: 'ob@liblother.test', institutionId: other, role: 'student', name: 'Other borrower' },
  ]).returning({ id: users.id })
  ;[ids.desk, ids.adm, ids.stu, ids.borrower, ids.obor] = people.map((p) => p.id) as [string, string, string, string, string]
  const t = await createTitle(A(ids.desk, 'library_staff'), { isbn: '978-0-262-03384-8', title: 'Algorithms', author: 'Cormen', year: 2009 })
  await addCopies(A(ids.desk, 'library_staff'), { titleId: t.id, accessionNos: Array.from({ length: 10 }, (_, i) => `ACC-${i}`) })
  await loan(inst, ids.borrower, '2026-11-10T18:29:00Z', '2026-11-12T05:00:00Z') // week of 9 Nov, returned the same week
  await loan(inst, ids.borrower, '2026-11-11T05:00:00Z', null) // week of 9 Nov, still out
  await loan(inst, ids.borrower, '2026-09-01T05:00:00Z', '2026-11-11T08:00:00Z') // an older loan: a return only
  await loan(inst, ids.borrower, '2026-11-30T01:00:00Z', null) // this week, partial
  await loan(inst, ids.borrower, '2026-10-11T18:30:00Z', null) // IST Monday 12 Oct: the first week
  await loan(inst, ids.borrower, '2026-10-11T18:29:00Z', null) // IST Sunday 11 Oct: before the window
  await loan(inst, ids.borrower, '2026-08-01T05:00:00Z', '2026-08-20T05:00:00Z') // far outside
})
after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, OTHER))
})

test('eight IST weeks from Monday, zero weeks filled, an older loan returned in range is a return only', async () => {
  const rows = await readLandingChart(A(ids.desk, 'library_staff'), NOW)
  assert.deepEqual(rows.map((r) => r.week), ['2026-10-12', '2026-10-19', '2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'])
  assert.deepEqual(rows.map((r) => [r.issued, r.returned]), [[1, 0], [0, 0], [0, 0], [0, 0], [2, 2], [0, 0], [0, 0], [1, 0]])
  assert.deepEqual(await readLandingChart(A(ids.adm, 'institution_admin'), NOW), rows)
})

test('a student is refused and nothing of another tenant is counted', async () => {
  await assert.rejects(readLandingChart(A(ids.stu, 'student'), NOW), { status: 403 })
  await assert.rejects(readLandingChart({ ...A(ids.desk, 'library_staff'), institutionId: null } as never, NOW), { status: 403 })
})

test('the page loads the chart only when asked and draws it only with its key', async () => {
  const page = pages.find((p) => p.path === '/')!
  const req = new Request('http://x/')
  assert.deepEqual(await page.loadChartBlocks!(A(ids.desk, 'library_staff') as never, req, []), {})
  assert.deepEqual(Object.keys(await page.loadChartBlocks!(A(ids.desk, 'library_staff') as never, req, ['circulation-by-week'])), ['p227_circulation_by_week'])
  const chart = (d: Record<string, unknown>) => page.sections({ out: 0, late: 0, loanDays: 14, finePerDay: '0', loans: [], ...d }).find((s) => s.kind === 'chart')
  assert.equal(chart({}), undefined)
  assert.deepEqual(chart({ p227_circulation_by_week: [] }), { kind: 'chart', id: 'circulation-by-week', title: 'Loans and returns by week', type: 'line', rows: 'p227_circulation_by_week',
    x: 'week', unit: 'number', series: [{ key: 'issued', label: 'Issued' }, { key: 'returned', label: 'Returned' }], empty: 'No data for these filters.' })
})
