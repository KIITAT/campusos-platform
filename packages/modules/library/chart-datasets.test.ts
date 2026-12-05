import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { registerChartDatasets } from '@campusos/module-framework/chart-datasets'
import { addCopies, createTitle, type Actor } from './api'
import { plugin } from './plugin'

/** The library chart datasets (P2-27 b1.07): circulation by IST day from the loan rows, occupancy through the tool. */

const SLUG = 'lib-chart'
const OTHER = 'lib-chart-other'
let inst = ''
let other = ''
const ids = { desk: '', adm: '', stu: '', borrower: '', obor: '' }
const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@libc.test`, role, institutionId: inst })
const load = (actor: Actor, from: string, to: string) =>
  plugin.chartLoaders!['library:circulation']!.load(actor as never, { dateRange: { from, to } }, new Date('2026-11-30T05:00:00Z'))

async function loan(tenant: string, borrower: string, issued: string, returned: string | null) {
  const titleId = (await createTitle(A(ids.desk, 'library_staff'), { isbn: `978-${Math.floor(Math.random() * 1e9)}`, title: `T${Math.random()}`, author: 'A', year: 2020 }).catch(async () => null))?.id
  void titleId
  const [row] = (await authDb.execute(sql`select id from library_copies where institution_id = ${tenant}::uuid and id not in (select copy_id from library_loans) limit 1`)).rows as { id: string }[]
  await authDb.execute(sql`insert into library_loans (institution_id, copy_id, borrower_id, issued_at, due_on, returned_at)
    values (${tenant}::uuid, ${row!.id}::uuid, ${borrower}, ${issued}::timestamptz, ${issued}::timestamptz + interval '14 days', ${returned}::timestamptz)`)
}

before(async () => {
  const rows = await authDb.insert(institutions).values([
    { slug: SLUG, name: 'Chart Library', allowedEmailDomains: ['libc.test'] },
    { slug: OTHER, name: 'Other Library', allowedEmailDomains: ['libcother.test'] },
  ]).returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id
  const people = await authDb.insert(users).values([
    { email: 'desk@libc.test', institutionId: inst, role: 'library_staff', name: 'Desk' },
    { email: 'adm@libc.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'stu@libc.test', institutionId: inst, role: 'student', name: 'Student' },
    { email: 'b@libc.test', institutionId: inst, role: 'student', name: 'Borrower' },
    { email: 'ob@libcother.test', institutionId: other, role: 'student', name: 'Other borrower' },
  ]).returning({ id: users.id })
  ;[ids.desk, ids.adm, ids.stu, ids.borrower, ids.obor] = people.map((p) => p.id) as [string, string, string, string, string]
  const t = await createTitle(A(ids.desk, 'library_staff'), { isbn: '978-0-262-03384-8', title: 'Algorithms', author: 'Cormen', year: 2009 })
  await addCopies(A(ids.desk, 'library_staff'), { titleId: t.id, accessionNos: Array.from({ length: 6 }, (_, i) => `ACC-${i}`) })
  // Issued 10 Nov IST (18:29 UTC), returned 12 Nov; issued 11 Nov and still out; an old loan returned inside the range;
  // a loan wholly outside the range.
  await loan(inst, ids.borrower, '2026-11-10T18:29:00Z', '2026-11-12T05:00:00Z')
  await loan(inst, ids.borrower, '2026-11-11T05:00:00Z', null)
  await loan(inst, ids.borrower, '2026-09-01T05:00:00Z', '2026-11-11T08:00:00Z')
  await loan(inst, ids.borrower, '2026-08-01T05:00:00Z', '2026-08-20T05:00:00Z')
})
after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, OTHER))
})

test('both datasets register: circulation by loader, occupancy through the explicit tool', () => {
  const ds = registerChartDatasets(plugin, structuredClone(plugin.manifest))
  assert.deepEqual(ds.map((d) => d.id), ['library:circulation', 'library:inside-now'])
  assert.equal(ds[1]!.toolId, 'library_count')
  assert.ok(ds[0]!.shareable && ds[0]!.maxRangeDays === 366)
})

test('loans and returns are counted by IST day, an older loan returned in range counts as a return only', async () => {
  const rows = (await load(A(ids.desk, 'library_staff'), '2026-11-10', '2026-11-13')).rows
  assert.deepEqual(rows, [
    ['2026-11-10', 0, 0],
    ['2026-11-11', 2, 1],
    ['2026-11-12', 0, 1],
    ['2026-11-13', 0, 0],
  ])
})

test('roles, ranges and the other tenant are enforced', async () => {
  await assert.rejects(load(A(ids.stu, 'student'), '2026-11-10', '2026-11-13'), /not permitted/)
  await assert.rejects(load(A(ids.desk, 'library_staff'), '2025-01-01', '2026-12-31'), /too many days/)
  const entry = plugin.chartLoaders!['library:circulation']!
  await assert.rejects(entry.load(A(ids.desk, 'library_staff') as never, {}, new Date()), /date range/)
  const theirs = { ...A(ids.obor, 'library_staff'), institutionId: other }
  assert.deepEqual((await load(theirs, '2026-11-10', '2026-11-11')).rows.map((r) => [r[1], r[2]]), [[0, 0], [0, 0]])
})
