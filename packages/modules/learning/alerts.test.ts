import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient } from './fixtures.test'

after(cleanup)

const api = () => import('./api/posts')
type Room = Awaited<ReturnType<typeof classroom>>

const today = () => new Date().toISOString().slice(0, 10)
const tomorrow = () => `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T17:00`
const homework = (r: Room, over: Record<string, unknown> = {}) => ({ target: `offering:${r.offering}`, kind: 'homework', title: 'Secret word', body: 'Page 4', forDate: today(), dueAt: tomorrow(), timeZone: 'UTC', ...over })

async function rows(text: string, values: unknown[]) {
  const owner = await ownerClient()
  try {
    return (await owner.query(text, values)).rows
  } finally {
    await owner.end()
  }
}
const sent = (r: Room) => rows(`select user_id, title, body, link from notifications where institution_id = $1 and module_id = 'learning' order by user_id`, [r.id])
const recipients = async (r: Room) => (await sent(r)).map((n) => n.user_id).sort()
/** The pupils of the class. Nobody else is told until a guardian has a page that lists the homework. */
const everybody = (r: Room) => [r.people.student.id, r.people.classmate.id].sort()
const hoursAgo = (r: Room, hours: number) => rows('update learn_alerts set alerted_at = now() - make_interval(hours => $2) where institution_id = $1', [r.id, hours])
/** Some days from now at 17:00. */
const later = (days: number) => `${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)}T17:00`

test('two posts in an hour give one message per student, and none to a guardian', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await createPost(r.actor('teacher'), homework(r))
  await createPost(r.actor('teacher'), homework(r))
  assert.deepEqual(await recipients(r), everybody(r))
})

test('after 8 hours the next post is told again, not after 7', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await createPost(r.actor('teacher'), homework(r))
  await hoursAgo(r, 7)
  await createPost(r.actor('teacher'), homework(r))
  assert.deepEqual(await recipients(r), everybody(r))
  await hoursAgo(r, 9)
  await createPost(r.actor('teacher'), homework(r))
  assert.deepEqual(await recipients(r), [...everybody(r), ...everybody(r)].sort())
})

test('two teachers posting at the same moment give one message', async () => {
  const { alertClass } = await import('./api/alerts')
  const { withTenant } = await import('@campusos/db')
  const r = await classroom()
  let release!: () => void
  let held!: () => void
  const holding = new Promise<void>((resolve) => { held = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const first = withTenant(r.id, async (tx) => {
    await alertClass(tx, r.id, r.section, today())
    held()
    await gate
  })
  await holding
  const second = withTenant(r.id, (tx) => alertClass(tx, r.id, r.section, today()))
  const early = await Promise.race([second.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))])
  release()
  await Promise.all([first, second])
  assert.equal(early, 'waiting')
  assert.deepEqual(await recipients(r), everybody(r))
})

test('the message holds no homework text', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await createPost(r.actor('teacher'), homework(r))
  const message = { title: 'New homework', body: 'New homework is posted. Open your homework list to see it.' }
  for (const n of await sent(r)) {
    assert.deepEqual(n, { user_id: n.user_id, ...message, link: '/m/learning/me' })
  }
  assert.equal((await sent(r)).length, 2)
})

test('a diary entry, a corrected text and a withdrawal tell nobody', async () => {
  const { createPost, updatePost, withdrawPost } = await api()
  const r = await classroom()
  await createPost(r.actor('classTeacher'), homework(r, { target: `section:${r.section}`, kind: 'diary', dueAt: undefined }))
  assert.equal((await sent(r)).length, 0)
  const { id } = await createPost(r.actor('teacher'), homework(r))
  await rows('delete from notifications where institution_id = $1', [r.id])
  await rows('delete from learn_alerts where institution_id = $1', [r.id])
  await updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'Other', dueAt: tomorrow() })
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' })
  assert.equal((await sent(r)).length, 0)
})

const MOVED = { title: 'Homework time changed', body: 'The due time of some homework has changed. Open your homework list to see it.', link: '/m/learning/me' }
const moved = async (r: Room) => (await sent(r)).filter((n) => n.title === MOVED.title)

test('a due time moved just after posting is told, once to each pupil', async () => {
  const { createPost, updatePost } = await api()
  const r = await classroom()
  const { id } = await createPost(r.actor('teacher'), homework(r))
  await updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'Sums', dueAt: later(2) })
  assert.deepEqual(await moved(r), everybody(r).map((user_id) => ({ user_id, ...MOVED })))
})

test('a moved due time does not silence the next new homework', async () => {
  const { createPost, updatePost } = await api()
  const r = await classroom()
  const { id } = await createPost(r.actor('teacher'), homework(r))
  await hoursAgo(r, 9)
  await rows('delete from notifications where institution_id = $1', [r.id])
  await updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'Sums', dueAt: later(2) })
  await createPost(r.actor('teacher'), homework(r))
  assert.deepEqual((await sent(r)).map((n) => n.title).sort(), [MOVED.title, MOVED.title, 'New homework', 'New homework'].sort())
})

test('homework withdrawn and set again with an earlier time is told', async () => {
  const { createPost, withdrawPost } = await api()
  const r = await classroom()
  const { id } = await createPost(r.actor('teacher'), homework(r, { dueAt: later(3) }))
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'due sooner' })
  await rows('delete from notifications where institution_id = $1', [r.id])
  await createPost(r.actor('teacher'), homework(r, { dueAt: later(2) }))
  assert.deepEqual(await recipients(r), everybody(r))
})

test('withdrawing homework whose due time has passed leaves the limit as it is', async () => {
  const { createPost, withdrawPost } = await api()
  const r = await classroom()
  const { id } = await createPost(r.actor('teacher'), homework(r))
  const [old] = await rows(`insert into learn_posts (institution_id, space_id, kind, title, for_date, due_at, time_zone, created_by)
    select institution_id, space_id, 'homework', 'Old', current_date - 3, now() - interval '1 day', 'UTC', created_by from learn_posts where id = $1 returning id`, [id])
  await withdrawPost(r.actor('teacher'), { postId: old!.id, reason: 'set by mistake' })
  assert.equal((await rows('select 1 from learn_alerts where institution_id = $1', [r.id])).length, 2)
})

test('withdrawing a diary entry leaves the limit as it is', async () => {
  const { createPost, withdrawPost } = await api()
  const r = await classroom()
  await createPost(r.actor('teacher'), homework(r))
  const { id } = await createPost(r.actor('classTeacher'), homework(r, { target: `section:${r.section}`, kind: 'diary', dueAt: undefined }))
  await withdrawPost(r.actor('classTeacher'), { postId: id, reason: 'set by mistake' })
  assert.equal((await rows('select 1 from learn_alerts where institution_id = $1', [r.id])).length, 2)
})

test('a post that fails tells nobody', async () => {
  const { createPost } = await api()
  const { registerNotificationChannel } = await import('@campusos/module-notices/api')
  const r = await classroom()
  const remove = registerNotificationChannel({ id: 'learn-test-broken', deliver: async () => { throw new Error('the channel is down') } })
  try {
    await assert.rejects(createPost(r.actor('teacher'), homework(r)), /the channel is down/)
  } finally {
    remove()
  }
  for (const table of ['learn_posts', 'learn_alerts']) assert.equal((await rows(`select 1 from ${table} where institution_id = $1`, [r.id])).length, 0, table)
  assert.equal((await sent(r)).length, 0)
})

async function parentsOn(r: Room, enabled = true) {
  const { authDb, institutionModules } = await import('@campusos/db')
  await authDb.insert(institutionModules).values({ institutionId: r.id, moduleId: 'parents', enabled })
}
const toGuardians = async (r: Room) => (await sent(r)).filter((n) => n.user_id === r.people.parent.id)

test('a guardian is told in their own words, with a link to that child', async () => {
  const { createPost, updatePost } = await api()
  const r = await classroom()
  await parentsOn(r)
  const { id } = await createPost(r.actor('teacher'), homework(r))
  const child = `/m/parents?studentId=${r.people.student.id}`
  assert.deepEqual(await toGuardians(r), [{ user_id: r.people.parent.id, title: 'New homework for your child', body: "New homework is posted for Person student. Open the child's page to see it.", link: child }])
  assert.equal((await sent(r)).length, 3, 'the unverified one is not told')
  await rows('delete from notifications where institution_id = $1', [r.id])
  await updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'Sums', dueAt: later(2) })
  assert.deepEqual(await toGuardians(r), [{ user_id: r.people.parent.id, title: 'Homework time changed for your child', body: "The due time of some of Person student's homework has changed. Open the child's page to see it.", link: child }])
})

test('a guardian of two children is told of each, with each one’s own link', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await parentsOn(r)
  await rows(`insert into parent_links (institution_id, parent_id, student_id, relation, verified_at) values ($1, $2, $3, 'mother', now())`, [r.id, r.people.parent.id, r.people.classmate.id])
  await createPost(r.actor('teacher'), homework(r))
  const links = (await toGuardians(r)).map((n) => n.link).sort()
  assert.deepEqual(links, [r.people.student.id, r.people.classmate.id].map((s) => `/m/parents?studentId=${s}`).sort())
})

test('a pupil who is also a guardian is not told twice', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await parentsOn(r)
  await rows(`insert into parent_links (institution_id, parent_id, student_id, relation, verified_at) values ($1, $2, $3, 'guardian', now())`, [r.id, r.people.classmate.id, r.people.student.id])
  await createPost(r.actor('teacher'), homework(r))
  assert.deepEqual(await recipients(r), [...everybody(r), r.people.parent.id].sort())
})

test('without the parent portal, and for an adult pupil, no guardian is told', async () => {
  const { createPost } = await api()
  const off = await classroom()
  await parentsOn(off, false)
  await createPost(off.actor('teacher'), homework(off))
  assert.deepEqual(await recipients(off), everybody(off))

  const adult = await classroom()
  await parentsOn(adult)
  await rows(`update users set date_of_birth = '1990-01-01' where id = $1`, [adult.people.student.id])
  await createPost(adult.actor('teacher'), homework(adult))
  assert.deepEqual(await recipients(adult), everybody(adult))
})
