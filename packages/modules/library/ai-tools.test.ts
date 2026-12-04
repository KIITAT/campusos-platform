import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { authorizeRoute } from '@campusos/module-framework'
import { registerAiTools } from '@campusos/module-framework/ai-tools'
import { addCopies, catalogue, createTitle, enterSession, getSettings, occupancy, setSettings, titlePage, type Actor } from './api'
import { aiTools, projectors } from './ai-tools'
import { plugin } from './plugin'

/** The library assistant tools (P2-25a1, pair 8): catalogue, circulation rules and the count inside. */

let n = 0
const SLUG = 'lib-ai-'

async function library(copies: number, inside: number) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'AI College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `desk@${tag}.test`, institutionId: id, role: 'library_staff', name: 'Desk' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'Alpha Student' },
      { email: `s2@${tag}.test`, institutionId: id, role: 'student', name: 'Beta Student' },
    ])
    .returning({ id: users.id })
  const a = (k: number, role: Actor['role'], m: string): Actor => ({ id: people[k]!.id, email: `${m}@${tag}.test`, role, institutionId: id })
  const desk = a(1, 'library_staff', 'desk')
  await setSettings(desk, { loanDays: 14, maxConcurrentLoans: 3, maxRenewals: 1, finePerDay: String(copies), graceDays: 0, blockAtOutstanding: '0', reason: 'ai test' })
  const title = await createTitle(desk, { isbn: '978-0-262-03384-8', title: 'Introduction to Algorithms', author: 'Cormen', year: 2009 })
  await addCopies(desk, { titleId: title.id, accessionNos: Array.from({ length: copies }, (_, k) => `A-${k}`) })
  for (let k = 0; k < inside; k++) await enterSession(desk, { studentId: people[2 + k]!.id })
  return { id, desk, admin: a(0, 'institution_admin', 'adm'), student: a(2, 'student', 's1') }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const project = (id: string, raw: unknown, args: Record<string, string | number> = {}) => projectors[id]!(raw, args)
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/

test('the descriptors validate and register from a verified manifest', () => {
  assert.deepEqual(aiTools.map((t) => t.id), ['library_catalogue', 'library_rules', 'library_count'])
  assert.deepEqual(registerAiTools(plugin, structuredClone(plugin.manifest)).map((t) => t.id), aiTools.map((t) => t.id))
  assert.ok(aiTools.find((t) => t.id === 'library_catalogue')!.roles.includes('student'))
})

test('library_catalogue gives title, copies, available and the exact total, per tenant', async () => {
  const [one, two] = [await library(3, 0), await library(5, 0)]
  const a = project('library_catalogue', await catalogue(one.student, 'algorithms', titlePage(new Request('https://x/'), '')))
  const b = project('library_catalogue', await catalogue(two.student, null))
  assert.deepEqual(a.rows, [['Introduction to Algorithms', 3, 3]])
  assert.deepEqual(b.rows, [['Introduction to Algorithms', 5, 5]])
  assert.equal(a.complete, true)
  assert.equal(a.total, 1)
  assert.doesNotMatch(JSON.stringify([a, b]), new RegExp(`${UUID.source}|978|Cormen|isbn|author`))
  assert.deepEqual(project('library_catalogue', await catalogue(one.student, 'nothing like it')).rows, [])
})

test('a page that has a next page is incomplete and says how many exist', () => {
  const raw = { rows: [{ title: 'A', copies: 1, available: 1 }], total: 120, next: 'cursor' }
  const out = project('library_catalogue', raw)
  assert.equal(out.complete, false)
  assert.equal(out.total, 120)
  assert.throws(() => project('library_catalogue', { rows: [{ title: 'A' }], total: 1, next: null }), /shape/)
})

test('library_rules and library_count answer from the desk, and are refused to a student', async () => {
  const c = await library(4, 2)
  const rules = project('library_rules', await getSettings(c.desk))
  assert.deepEqual(rules.rows, [[14, 0, 3, 1, 400]])
  assert.doesNotMatch(JSON.stringify(rules), /opensAt|blockAt|maxFine/)
  assert.deepEqual(project('library_count', await occupancy(c.desk)).rows, [[2]])
  assert.deepEqual(project('library_count', await occupancy((await library(1, 0)).desk)).rows, [[0]])
  await assert.rejects(() => occupancy(c.student))
  for (const id of ['library_rules', 'library_count']) {
    const t = aiTools.find((x) => x.id === id)!
    const route = plugin.routes.find((r) => r.method === 'GET' && r.path === t.paths[0])!
    assert.equal(authorizeRoute(plugin.manifest, route, 'student'), 'deny')
    assert.equal(authorizeRoute(plugin.manifest, route, 'faculty'), 'deny')
    assert.equal(authorizeRoute(plugin.manifest, route, 'library_staff'), 'allow')
  }
})
