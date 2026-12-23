import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCsvRecords } from '@campusos/module-framework'
import * as reg from './api'
import { routes } from './routes'
import { pages } from './pages'
import { routeRoles } from './route-roles'
import { cleanup, closeOwner, college, programme, student } from './fixture'

/** Every return table downloads as CSV with its header row first (P3-02c, decision 2181). */

const SLUG = 'reg-rr-'
after(async () => {
  await cleanup(SLUG)
  await closeOwner()
})

const route = (path: string) => routes.find((r) => r.path === path)!

test('every table downloads as CSV with the header row first', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate')
  await student(c, { programId: p, declaredOn: '2024-07-10', category: 'sc', gender: 'M' })
  await reg.saveSettings(c.admin, { udiseCode: '07010100101', stateCode: 'KA' })
  for (const [name, qs, tables] of [
    ['naac', 'lastYear=2025', await reg.naacReturn(c.admin, { lastYear: 2025 })],
    ['udise', 'academicYear=2025', await reg.udiseReturn(c.admin, { academicYear: 2025 })],
    ['aishe', 'surveyYear=2024', await reg.aisheReturn(c.admin, { surveyYear: 2024 })],
    ['nirf', 'rankingYear=2026', await reg.nirfReturn(c.admin, { rankingYear: 2026 })],
  ] as const) {
    for (const t of tables) {
      const res = (await route(`/returns/${name}/csv`).handler(c.admin as never, new Request(`http://x/?${qs}&table=${t.id}`))) as Response
      assert.match(res.headers.get('content-type') ?? '', /text\/csv/)
      const recs = parseCsvRecords(await res.text())
      assert.deepEqual(recs[0]!.cells, t.columns, `${name}/${t.id}`)
    }
  }
})

test('a bad year is a 400, and every return route and page is administrators only', async () => {
  const c = await college(SLUG)
  await assert.rejects(Promise.resolve().then(() => route('/returns/aishe').handler(c.admin as never, new Request('http://x/?surveyYear=abc'))), (e) => (e as { code?: string }).code === 'invalid')
  for (const k of Object.keys(routeRoles).filter((k) => k.includes('/returns/'))) assert.deepEqual([...routeRoles[k]!].sort(), ['institution_admin', 'super_admin'])
  for (const pg of pages.filter((x) => ['/aishe', '/nirf', '/udise', '/naac'].includes(x.path))) assert.ok(!pg.roles?.includes('student' as never))
})

test('a return page without its code (state for NIRF, UDISE for UDISE+) says so and links to the settings (V-2)', async () => {
  const c = await college(SLUG)
  for (const [path, needs] of [['/nirf', /state code/], ['/udise', /UDISE code/]] as const) {
    const page = pages.find((p) => p.path === path)!
    const sections = page.sections(await page.load(c.admin as never, new Request('http://x/')))
    assert.ok(sections.some((s) => s.kind === 'note' && needs.test(s.text)), path)
    assert.ok(sections.some((s) => s.kind === 'links' && (s.links as { href: string }[]).some((l) => l.href === '/m/regulator')), path)
  }
})
