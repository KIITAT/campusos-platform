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

test('a corrected due time is told to the class, under the same limit', async () => {
  const { createPost, updatePost } = await api()
  const r = await classroom()
  const { id } = await createPost(r.actor('teacher'), homework(r))
  await updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'Sums', dueAt: later(2) })
  assert.equal((await sent(r)).length, 2, 'told an hour ago')
  await hoursAgo(r, 9)
  await rows('delete from notifications where institution_id = $1', [r.id])
  await updatePost(r.actor('teacher'), { postId: id, revision: 2, title: 'Sums', dueAt: later(3) })
  const message = { title: 'Homework time changed', body: 'The due time of some homework has changed. Open your homework list to see it.', link: '/m/learning/me' }
  assert.deepEqual(await sent(r), everybody(r).map((user_id) => ({ user_id, ...message })))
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
