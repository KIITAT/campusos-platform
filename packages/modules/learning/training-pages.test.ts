import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import type { PluginActor, PluginForm, PluginSection, Role } from '@campusos/module-framework'
import { classroom, cleanup, company } from './fixtures.test'
import { addPeople, rows, today, type Co } from './training-fixtures.test'
import * as api from './api'

after(cleanup)

async function open(actor: PluginActor, path: string, query = ''): Promise<PluginSection[]> {
  const { pages } = await import('./pages')
  const page = pages.find((p) => p.path === path)!
  assert.ok(page, path)
  assert.ok(page.roles.includes(actor.role), `${actor.role} may not open ${path}`)
  return page.sections(await page.load(actor, new Request(`http://x.example/m/learning${path}${query}`)))
}
const forms = (sections: PluginSection[]) => sections.filter((s): s is PluginForm => s.kind === 'form')
const titles = (sections: PluginSection[]) => forms(sections).filter((f) => f.method !== 'GET').map((f) => f.title ?? f.submit)
const text = (sections: PluginSection[]) => JSON.stringify(sections)

async function fire(c: Co, finish: 'self' | 'recorded' = 'self') {
  const { id } = await api.addTraining(c.actor('admin'), { title: 'Fire safety', body: 'Walk to the yard', link: 'https://a.example/fire', finish, days: 14 })
  await api.assign(c.actor('admin'), { trainingId: id, group: 'department:kitchen', dueOn: await today(c, 14) })
  return id
}

test('every page loads for each of its roles, in a company without any class', async () => {
  const c = await company()
  const t = await fire(c)
  const admin = c.actor('admin')
  assert.match(text(await open(admin, '/')), /There is no class here\. Staff training is under Training\./)
  for (const who of ['chef', 'porter', 'packer', 'teacher', 'head', 'accounts'] as const) assert.ok((await open(c.actor(who), '/training')).length > 0, who)
  const mine = text(await open(c.actor('chef'), '/training/item', `?trainingId=${t}`))
  assert.ok(mine.includes('I have finished') && mine.includes('Open a.example') && mine.includes(`/api/v1/modules/learning/training/link?trainingId=${t}`), mine)
  assert.ok(mine.includes('Press this only after you have read it or taken the course.'))
  assert.match(text(await open(admin, '/training/item', `?trainingId=${t}`)), /Walk to the yard/)
  assert.match(text(await open(admin, '/training/manage')), /New training/)
  const register = await open(admin, '/training/register', `?trainingId=${t}`)
  assert.deepEqual(titles(register), ['Assign', 'Add new people', 'Change', 'Close'])
  assert.match(text(register), /Adds everyone who joined these groups since: Department: kitchen\./)
  assert.ok(register.some((s) => s.kind === 'table' && s.paging && s.bulk?.[0]?.path === '/training/cancel'))
  assert.match(text(await open(admin, '/training/record', `?trainingId=${t}`)), /Record as done/)
  const { pages } = await import('./pages')
  const people = pages.find((p) => p.path === '/training/people')!
  const found = await people.load(admin, new Request(`http://x.example/m/learning/training/people?trainingId=${t}&q=cl`))
  assert.deepEqual((found.found as { name: string; id: string }[]).map((f) => [f.name, f.id]), [['Cleaner', `staff:${c.staff.Cleaner}`]])
  assert.match(text(await open(admin, '/training/people', `?trainingId=${t}`)), /Due in 14 days from today\./)
})

test('a recorded training has no button, and a closed one no forms', async () => {
  const c = await company()
  const t = await fire(c, 'recorded')
  const mine = text(await open(c.actor('chef'), '/training/item', `?trainingId=${t}`))
  assert.ok(!mine.includes('I have finished') && mine.includes('The office records this one after the course.'), mine)
  await api.closeTraining(c.actor('admin'), { trainingId: t, reason: 'replaced by a course' })
  assert.deepEqual(titles(await open(c.actor('admin'), '/training/register', `?trainingId=${t}`)), [])
})

test('without hr the note is there and with hr it is not', async () => {
  const c = await company()
  const note = /Only people with a login are listed\. Switch on Staff to record training for people without one\./
  assert.doesNotMatch(text(await open(c.actor('admin'), '/training/manage')), note)
  await rows(`update institution_modules set enabled = false where institution_id = $1 and module_id = 'hr'`, [c.id])
  assert.match(text(await open(c.actor('admin'), '/training/manage')), note)
})

test('who sees what: an accountant has My training and nothing of homework; pupils and guardians see no training page', async () => {
  const { manifest } = await import('./manifest')
  const { pages } = await import('./pages')
  const menu = (role: Role) => manifest.navEntries.filter((e) => e.roles.includes(role)).map((e) => e.href)
  for (const role of ['accounts_staff', 'library_staff', 'hostel_staff'] as const) {
    assert.ok(manifest.rolesWithAccess.includes(role))
    assert.deepEqual(menu(role), ['/m/learning/training'])
    assert.ok(!pages.find((p) => p.path === '/')!.roles.includes(role))
  }
  assert.deepEqual(menu('institution_admin'), ['/m/learning', '/m/learning/material', '/m/learning/files', '/m/learning/training/manage', '/m/learning/training'])
  assert.deepEqual(menu('super_admin'), ['/m/learning', '/m/learning/material', '/m/learning/files', '/m/learning/training/manage'])
  const training = pages.filter((p) => p.path.startsWith('/training'))
  assert.equal(training.length, 6)
  for (const page of training) for (const role of ['student', 'parent'] as const) assert.ok(!page.roles.includes(role), `${role} ${page.path}`)
})

test('a college keeps the old text for a teacher without a class', async () => {
  const r = await classroom()
  const none = text(await open(r.actor('stranger'), '/'))
  assert.match(none, /You have no class to post to\./)
  assert.doesNotMatch(none, /Staff training/)
})

test('the grid is split at 200', async () => {
  const c = await company()
  await addPeople(c, 253)
  const { id: t } = await api.addTraining(c.actor('admin'), { title: 'Fire safety', finish: 'recorded', days: 14 })
  await api.assign(c.actor('admin'), { trainingId: t, group: 'all', dueOn: await today(c, 14) })
  const { pages } = await import('./pages')
  const record = pages.find((p) => p.path === '/training/record')!
  for (const [from, n] of [['', 200], ['&from=200', 66]] as const) {
    const data = await record.load(c.actor('admin'), new Request(`http://x.example/m/learning/training/record?trainingId=${t}${from}`))
    assert.equal((data.openRows as unknown[]).length, n)
    const links = record.sections(data).find((s) => s.kind === 'links' && s.title === 'People')
    assert.ok(links?.kind === 'links')
    assert.deepEqual(links.links.map((l) => l.label), ['1 to 200', '201 to 266'])
  }
})

test('what the pages say is true: the note, the count, a leaver, a long list of groups (NEW-2422)', async () => {
  const c = await company()
  const t = await fire(c, 'recorded')
  const admin = c.actor('admin')
  const [chef] = await rows('select id from learn_enrolments where training_id = $1 and staff_id = $2', [t, c.staff.Chef])
  await api.recordTraining(admin, { trainingId: t, completedOn: await today(c), note: 'held by Meera', rows: [{ enrolmentId: chef!.id, done: true }] })
  // The hint on "Record as done" says the person sees the note.
  assert.match(text(await open(admin, '/training/record', `?trainingId=${t}`)), /Seen by the person\./)
  assert.ok((await api.myTrainings(c.actor('chef')))[0]!.note === 'held by Meera')
  assert.ok((await open(c.actor('chef'), '/training')).some((s) => s.kind === 'table' && s.columns.some((col) => col.key === 'note')))
  // The column counts entries, not people: a renewal adds one.
  const table = (await open(admin, '/training/manage')).find((s) => s.kind === 'table')!
  assert.equal(table.kind === 'table' && table.columns.find((col) => col.key === 'people')!.label, 'Entries')
  await assert.rejects(api.assignPeople(admin, { trainingId: t, ids: [`staff:${c.staff.Gone}`] }), { code: 'no_longer_staff' })
  const cut = /Only the first 300 choices are listed\./
  assert.doesNotMatch(text(await open(admin, '/training/register', `?trainingId=${t}`)), cut)
  await rows(`insert into hr_staff (institution_id, employee_code, name, designation, department, joined_on)
    select $1, 'G' || g, 'Zed ' || g, 'Helper', 'Dept ' || lpad(g::text, 4, '0'), public.campusos_today() - 30 from generate_series(1, 300) g`, [c.id])
  assert.match(text(await open(admin, '/training/register', `?trainingId=${t}`)), cut)
})
