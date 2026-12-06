import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutionModules, institutions, users } from '@campusos/db'
import { addRooms, allocate, createBlock, createMess, createPlan, requestRoom, subscribe, type Actor } from './api'
import { paths } from './api/openapi'
import { manifest } from './manifest'
import { pages } from './pages'
import { routes } from './routes'
import { routeRoles } from './route-roles'

/** The mess and room-request pages: every table, option list and form they draw is backed by data, a route and the spec. */

const SLUG = 'hostel-pages-'
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

test('the mess and room-request pages load for a student, a warden and an administrator, and every form has a route', async () => {
  const tag = `${SLUG}1`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Pages College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `warden@${tag}.test`, institutionId: id, role: 'hostel_staff', name: 'Warden' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One' },
    ])
    .returning({ id: users.id })
  await authDb.insert(institutionModules).values({ institutionId: id, moduleId: 'hostel', enabled: true }).onConflictDoNothing()
  const A = (k: number, role: Actor['role']): Actor => ({ id: people[k]!.id, email: `u${k}@${tag}.test`, role, institutionId: id })
  const [admin, warden, student] = [A(0, 'institution_admin'), A(1, 'hostel_staff'), A(2, 'student')]
  const block = await createBlock(warden!, { code: 'a', name: 'A Block' })
  const rooms = await addRooms(warden!, { blockId: block.id, numbers: ['101', '102'], floor: 1, capacity: 2 })
  await allocate(warden!, { roomId: rooms[0]!.id, studentId: student!.id, allocatedOn: '2026-01-05' })
  const mess = await createMess(warden!, { name: 'Main mess' })
  const plan = await createPlan(admin!, { messId: mess.id, name: 'Full board', monthlyFee: '3000' })
  await subscribe(student!, { planId: plan.id })
  await requestRoom(student!, { kind: 'change', reason: 'Too noisy near the stairs' })

  const wanted = ['/mess', '/requests']
  assert.deepEqual(pages.filter((p) => wanted.includes(p.path)).map((p) => p.path).sort(), wanted)
  const navs = manifest.navEntries.filter((n) => wanted.some((w) => n.href === `/m/hostel${w}`))
  assert.equal(navs.length, 2)

  for (const actor of [student!, warden!, admin!]) {
    for (const page of pages.filter((p) => wanted.includes(p.path))) {
      assert.ok(page.roles.includes(actor.role as never), `${page.path} for ${actor.role}`)
      const data = await page.load(actor, new Request(`http://college.test/m/hostel${page.path}`))
      for (const section of page.sections(data)) {
        if (section.kind === 'table') assert.ok(Array.isArray(data[section.rows]), `${page.path}: rows ${section.rows}`)
        if (section.kind !== 'form') continue
        if (section.roles && !section.roles.includes(actor.role as never)) continue
        for (const f of section.fields) if (typeof f.options === 'string') assert.ok(Array.isArray(data[f.options]), `${page.path}: options ${f.options}`)
        if (section.method === 'GET') continue
        const method = section.method ?? 'POST'
        assert.ok(routes.some((r) => r.method === method && r.path === section.path), `${method} ${section.path}`)
        assert.ok((paths as Record<string, Record<string, unknown>>)[`/api/v1/modules/hostel${section.path}`]?.[method.toLowerCase()], `spec ${method} ${section.path}`)
        // The form is offered only to roles the route lets in.
        const allowed = routeRoles[`${method} ${section.path}`] as readonly string[]
        assert.ok(allowed.includes(actor.role), `${actor.role} may ${method} ${section.path}`)
      }
    }
  }
})
