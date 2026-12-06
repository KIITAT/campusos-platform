import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { addRooms, addScope, allocate, createBlock, raiseTicket, type Actor } from './api'
import { pages } from './pages'

const SLUG = 'htp-test'
let inst = ''
const ids = { adm: '', wf: '', s1: '' }
let ticketId = ''

const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@htp.test`, role, institutionId: inst })

before(async () => {
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Page College', allowedEmailDomains: ['htp.test'] }).returning({ id: institutions.id })
  inst = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@htp.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'wf@htp.test', institutionId: inst, role: 'hostel_staff', name: 'Warden' },
      { email: 's1@htp.test', institutionId: inst, role: 'student', name: 'S One' },
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.wf, ids.s1] = people.map((p) => p.id) as [string, string, string]
  const block = (await createBlock(A(ids.adm, 'institution_admin'), { code: 'a', name: 'A' })).id
  const room = (await addRooms(A(ids.adm, 'institution_admin'), { blockId: block, numbers: ['201'], floor: 2, capacity: 2 }))[0]!.id
  await allocate(A(ids.adm, 'institution_admin'), { roomId: room, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await addScope(A(ids.adm, 'institution_admin'), { userId: ids.wf, level: 'floor', blockId: block, floor: 2 })
  ticketId = (await raiseTicket(A(ids.s1, 'student'), { category: 'water', title: 'No water', description: 'The tap is dry', roomId: room })).id
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

const render = async (path: string, actor: Actor, query = '') => {
  const page = pages.find((p) => p.path === path)!
  const data = await page.load!(actor as never, new Request(`https://x${path}${query}`))
  return { data, sections: page.sections(data as never) }
}

test('the maintenance page renders for a student, a warden and an administrator', async () => {
  for (const a of [A(ids.s1, 'student'), A(ids.wf, 'hostel_staff'), A(ids.adm, 'institution_admin')]) {
    const { data, sections } = await render('/tickets', a)
    assert.equal((data as { tickets: unknown[] }).tickets.length, 1)
    assert.ok(sections.some((s) => s.kind === 'table'))
    assert.ok(sections.filter((s) => s.kind === 'form').length >= 2)
  }
})

test('the detail page shows only the actions the caller may take', async () => {
  const forms = async (a: Actor) =>
    (await render('/tickets', a, `?id=${ticketId}`)).sections.filter((s) => s.kind === 'form').map((s) => (s as { path: string }).path)
  const student = await forms(A(ids.s1, 'student'))
  assert.ok(student.includes('/tickets/cancel'))
  assert.ok(!student.includes('/tickets/acknowledge'))
  const warden = await forms(A(ids.wf, 'hostel_staff'))
  assert.ok(warden.includes('/tickets/acknowledge'))
  assert.ok(warden.includes('/tickets/status'))
  assert.ok(!warden.includes('/tickets/confirm'))
})

test('the settings page is for administrators and lists the categories', async () => {
  const page = pages.find((p) => p.path === '/ticket-settings')!
  assert.deepEqual(page.roles, ['institution_admin', 'super_admin'])
  const { data } = await render('/ticket-settings', A(ids.adm, 'institution_admin'))
  assert.equal((data as { cats: unknown[] }).cats.length, 8)
})
