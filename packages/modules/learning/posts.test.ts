import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient, type Who } from './fixtures.test'

after(cleanup)

const api = () => import('./api/posts')
type Room = Awaited<ReturnType<typeof classroom>>

const today = () => new Date().toISOString().slice(0, 10)
/** Tomorrow at 17:00, as a datetime-local input sends it. */
const tomorrow = () => `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T17:00`
const homework = (r: Room, over: Record<string, unknown> = {}) => ({ target: `offering:${r.offering}`, kind: 'homework', title: 'Sums', body: 'Page 4', forDate: today(), dueAt: tomorrow(), timeZone: 'UTC', ...over })
const refused = (status: number, code: string) => (e: { status?: number; code?: string }) => e.status === status && e.code === code

async function rows(text: string, values: unknown[]) {
  const owner = await ownerClient()
  try {
    return (await owner.query(text, values)).rows
  } finally {
    await owner.end()
  }
}
const posts = (r: Room) => rows('select * from learn_posts where institution_id = $1 order by created_at', [r.id])

test("the class's teacher, class teacher, own head and an administrator may post", async () => {
  const { createPost } = await api()
  const r = await classroom()
  for (const who of ['teacher', 'classTeacher', 'head', 'admin'] as Who[]) await createPost(r.actor(who), homework(r))
  // The section's diary is the class teacher's, the programme head's and the administrator's (not a subject teacher's).
  for (const who of ['classTeacher', 'head', 'admin'] as Who[]) await createPost(r.actor(who), homework(r, { target: `section:${r.section}`, kind: 'diary', dueAt: undefined }))
  await assert.rejects(createPost(r.actor('teacher'), homework(r, { target: `section:${r.section}` })), refused(403, 'not_your_class'))
  assert.equal((await posts(r)).length, 7)
})

test('another teacher, a head of another department, a student, a parent and an accountant may not', async () => {
  const { createPost, updatePost, withdrawPost } = await api()
  const r = await classroom()
  const made = await createPost(r.actor('teacher'), homework(r))
  for (const who of ['stranger', 'otherHead', 'student', 'parent', 'accounts'] as Who[]) {
    for (const target of [`offering:${r.offering}`, `section:${r.section}`]) {
      await assert.rejects(createPost(r.actor(who), homework(r, { target })), refused(403, 'not_your_class'), who)
    }
    await assert.rejects(updatePost(r.actor(who), { postId: made.id, revision: 1, title: 'Other', dueAt: tomorrow() }), refused(403, 'not_your_class'), who)
    await assert.rejects(withdrawPost(r.actor(who), { postId: made.id, reason: 'not mine to do' }), refused(403, 'not_your_class'), who)
  }
  assert.deepEqual((await posts(r)).map((p) => [p.title, p.withdrawn_at]), [['Sums', null]])
  const other = await classroom()
  await assert.rejects(createPost(other.actor('admin'), homework(r)), refused(404, 'no_such_class'))
  await assert.rejects(createPost(r.actor('admin'), homework(r, { target: 'room:1' })), refused(404, 'no_such_class'))
})

test('a head whose department owns the course but not the programme may post', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await rows('update academic_courses set department_id = $1 where id = $2', [r.otherDept, r.course])
  await createPost(r.actor('otherHead'), homework(r))
  assert.equal((await posts(r)).length, 1)
})

test('a person whose role changed since sign-in is refused', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await rows(`update users set role = 'student' where id = $1`, [r.people.teacher.id])
  await assert.rejects(createPost(r.actor('teacher'), homework(r)), refused(403, 'not_your_class'))
  await assert.rejects(createPost({ ...r.actor('accounts'), role: 'institution_admin' }, homework(r)), refused(403, 'not_your_class'))
  assert.equal((await posts(r)).length, 0)
})

test('the same key posts once', async () => {
  const { createPost } = await api()
  const r = await classroom()
  const actor = { ...r.actor('teacher'), idempotencyKey: randomUUID() }
  const input = homework(r)
  const first = await createPost(actor, input)
  const second = await createPost(actor, input)
  assert.equal(second.id, first.id)
  assert.equal((await posts(r)).length, 1)
  await assert.rejects(createPost(actor, { ...input, title: 'Other' }), refused(409, 'idempotency_key_reused'))
})

test('two first posts to a class at the same moment make one space', async () => {
  const { createPost } = await api()
  const { spaceFor } = await import('./api/core')
  const { withTenant } = await import('@campusos/db')
  const r = await classroom()
  let release!: () => void
  let held!: () => void
  const holding = new Promise<void>((resolve) => { held = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const first = withTenant(r.id, async (tx) => {
    const id = await spaceFor(tx, r.actor('teacher'), { kind: 'class', offeringId: r.offering })
    held()
    await gate
    return id
  })
  await holding
  const second = createPost(r.actor('classTeacher'), homework(r))
  const early = await Promise.race([second.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))])
  release()
  await Promise.all([first, second])
  assert.equal(early, 'waiting')
  assert.equal((await rows('select 1 from learn_spaces where institution_id = $1', [r.id])).length, 1)
})

test("a due time is read in the post's zone", async () => {
  const { createPost } = await api()
  const r = await classroom()
  await createPost(r.actor('teacher'), homework(r, { dueAt: '2031-03-09T17:00', timeZone: 'America/New_York' }))
  assert.equal(((await posts(r))[0]!.due_at as Date).toISOString(), '2031-03-09T21:00:00.000Z')
  await assert.rejects(createPost(r.actor('teacher'), homework(r, { timeZone: 'Nowhere/City' })), refused(400, 'bad_time_zone'))
  await assert.rejects(createPost(r.actor('teacher'), homework(r, { dueAt: '2020-01-01T10:00' })), refused(400, 'due_in_past'))
  await assert.rejects(createPost(r.actor('teacher'), homework(r, { dueAt: undefined })), refused(400, 'due_required'))
  await assert.rejects(createPost(r.actor('teacher'), homework(r, { kind: 'diary' })), refused(400, 'due_not_allowed'))
  await assert.rejects(createPost(r.actor('teacher'), homework(r, { forDate: '2001-01-01' })), refused(400, 'bad_day'))
})

test('an old page cannot overwrite a correction', async () => {
  const { createPost, updatePost, withdrawPost } = await api()
  const r = await classroom()
  const { id } = await createPost(r.actor('teacher'), homework(r))
  await updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'First', dueAt: tomorrow() })
  await assert.rejects(updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'Second', dueAt: tomorrow() }), refused(409, 'changed_since'))
  await assert.rejects(updatePost(r.actor('teacher'), { postId: id, revision: 2, title: 'First', dueAt: `${today()}T00:00` }), refused(409, 'due_only_later'))
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' })
  await assert.rejects(updatePost(r.actor('teacher'), { postId: id, revision: 3, title: 'Third', dueAt: tomorrow() }), refused(409, 'withdrawn'))
  await assert.rejects(withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' }), refused(409, 'withdrawn'))
  await assert.rejects(withdrawPost(r.actor('teacher'), { postId: randomUUID(), reason: 'set by mistake' }), refused(404, 'no_such_post'))
  const audits = await rows(`select action, reason from audit_log where institution_id = $1 and module_id = 'learning' order by seq`, [r.id])
  assert.deepEqual(audits.map((a) => [a.action, a.reason]), [['learning.posted', 'homework posted'], ['learning.corrected', 'homework corrected'], ['learning.withdrawn', 'set by mistake']])
})

test('links', async () => {
  const { createPost } = await api()
  const r = await classroom()
  for (const link of ['http://a.example', 'https://user:pw@a.example', 'https://localhost', 'javascript:alert(1)', 'https://a.example/a b']) {
    await assert.rejects(createPost(r.actor('teacher'), homework(r, { link })), refused(400, 'bad_link'), link)
  }
  await createPost(r.actor('teacher'), homework(r, { link: 'https://a.example/x?y=1' }))
  assert.deepEqual((await posts(r)).map((p) => p.link_url), ['https://a.example/x?y=1'])
})

test('a wrong link can be removed', async () => {
  const { createPost, updatePost, zoneFor } = await api()
  const { withTenant } = await import('@campusos/db')
  const r = await classroom()
  const zone = () => withTenant(r.id, (tx) => zoneFor(tx, r.actor('teacher')))
  assert.equal(await zone(), null)
  const { id } = await createPost(r.actor('teacher'), homework(r, { link: 'https://a.example/wrong', timeZone: 'Europe/Paris' }))
  assert.equal(await zone(), 'Europe/Paris')
  const stored = (await posts(r))[0]!.due_at as Date
  await updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'Sums', dueAt: tomorrow() })
  const [post] = await posts(r)
  assert.equal(post!.link_url, null)
  assert.equal(post!.body, '')
  assert.equal((post!.due_at as Date).getTime(), stored.getTime())
  const [audit] = await rows(`select detail from audit_log where institution_id = $1 and action = 'learning.corrected'`, [r.id])
  const detail = audit!.detail as { old: { link: string; body: string } }
  assert.equal(detail.old.link, 'https://a.example/wrong')
  assert.equal(detail.old.body, 'Page 4')
  await assert.rejects(updatePost(r.actor('teacher'), { postId: id, revision: 2, title: 'Sums' }), refused(400, 'due_required'))
})
