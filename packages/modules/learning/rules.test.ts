import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient, portalOn } from './fixtures.test'

after(cleanup)

const api = () => import('./api')
type Room = Awaited<ReturnType<typeof classroom>>

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const homework = (r: Room, over: Record<string, unknown> = {}) => ({ target: `offering:${r.offering}`, kind: 'homework', title: 'Secret word', body: 'Page four', forDate: day(0), dueAt: `${day(1)}T17:00`, timeZone: 'UTC', ...over })
const diary = (r: Room, over: Record<string, unknown> = {}) => homework(r, { target: `section:${r.section}`, kind: 'diary', dueAt: undefined, ...over })
const refused = (status: number, code: string) => (e: { status?: number; code?: string }) => e.status === status && e.code === code

async function rows(text: string, values: unknown[] = []) {
  const owner = await ownerClient()
  try {
    return (await owner.query(text, values)).rows
  } finally {
    await owner.end()
  }
}
async function posted(over: Record<string, unknown> = {}) {
  const { createPost } = await api()
  const r = await classroom()
  await portalOn(r.id)
  const { id } = await createPost(r.actor('teacher'), homework(r, over))
  return { r, id }
}

/**
 * Another session holds the post (as a change to it does) and changes it, `act` starts meanwhile, and the change is
 * committed. An operation that locks the post first reads what was committed.
 */
async function whileAnotherChanges(postId: string, change: string, act: () => Promise<unknown>) {
  const owner = await ownerClient()
  try {
    await owner.query('begin')
    await owner.query('select 1 from learn_posts where id = $1 for no key update', [postId])
    await owner.query(`update learn_posts set ${change} where id = $1`, [postId])
    const done = act().then(() => 'done', (e: { code?: string }) => e.code ?? String(e))
    await new Promise((resolve) => setTimeout(resolve, 500))
    await owner.query('commit')
    return await done
  } finally {
    await owner.end()
  }
}

test('saving ticks waits for a change to the post', async () => {
  const { saveTicks } = await api()
  const { r, id } = await posted()
  const answer = await whileAnotherChanges(id, "withdrawn_at = now(), withdraw_reason = 'set by mistake'", () =>
    saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: r.people.student.id, state: 'done' }] }))
  assert.equal(answer, 'withdrawn')
})

test('a correction waits for another correction', async () => {
  const { updatePost } = await api()
  const { r, id } = await posted()
  const answer = await whileAnotherChanges(id, "title = 'Theirs'", () => updatePost(r.actor('teacher'), { postId: id, revision: 1, title: 'Mine', dueAt: `${day(1)}T17:00` }))
  assert.equal(answer, 'changed_since')
})

test('a withdrawal waits for another withdrawal', async () => {
  const { withdrawPost } = await api()
  const { r, id } = await posted()
  const answer = await whileAnotherChanges(id, "withdrawn_at = now(), withdraw_reason = 'set by mistake'", () => withdrawPost(r.actor('classTeacher'), { postId: id, reason: 'set twice' }))
  assert.equal(answer, 'withdrawn')
})

test('a diary entry takes no ticks', async () => {
  const { createPost, saveTicks } = await api()
  const r = await classroom()
  const { id } = await createPost(r.actor('classTeacher'), diary(r))
  await assert.rejects(saveTicks(r.actor('classTeacher'), { postId: id, rows: [{ studentId: r.people.student.id, state: 'done' }] }), refused(404, 'no_such_post'))
})

test('a pupil sees what was due, or taught, in the last 14 days', async () => {
  const { studentPosts } = await api()
  const { r, id } = await posted()
  const add = (title: string, lesson: number, due: number) => rows(`insert into learn_posts (institution_id, space_id, kind, title, for_date, due_at, time_zone)
    select institution_id, space_id, 'homework', $2, current_date - $3::int, now() - make_interval(days => $4), 'UTC' from learn_posts where id = $1`, [id, title, lesson, due])
  await add('taught 13 days ago', 13, 15)
  await add('due 13 days ago', 30, 13)
  await add('both older', 15, 15)
  const titles = (await studentPosts(r.actor('student'), r.people.student.id)).items.map((p) => p.title)
  assert.deepEqual(titles.sort(), ['Secret word', 'due 13 days ago', 'taught 13 days ago'])
})

test('staff see the newest 100 posts of a class', async () => {
  const { classPosts } = await api()
  const { r, id } = await posted()
  await rows(`insert into learn_posts (institution_id, space_id, kind, title, for_date, time_zone)
    select institution_id, space_id, 'diary', 'Diary ' || n, current_date - 1, 'UTC' from learn_posts, generate_series(1, 101) n where id = $1`, [id])
  const list = await classPosts(r.actor('teacher'), `offering:${r.offering}`)
  assert.equal(list.length, 100)
  assert.equal(list[0]!.postId, id)
})

test('an erased teacher may not post', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await rows('update users set erased_at = now() where id = $1', [r.people.teacher.id])
  await assert.rejects(createPost(r.actor('teacher'), homework(r)), refused(403, 'not_your_class'))
})

test('the stored address is shown to staff only', async () => {
  const { postView } = await api()
  const { r, id } = await posted({ link: 'https://a.example/x' })
  assert.equal((await postView(r.actor('teacher'), id)).linkUrl, 'https://a.example/x')
  for (const who of ['student', 'parent'] as const) {
    const view = await postView(r.actor(who), id)
    assert.ok(!('linkUrl' in view) && view.linkHost === 'a.example', who)
  }
})

test('the trail of a post holds no homework text, and the post keeps why it was withdrawn', async () => {
  const { withdrawPost } = await api()
  const { r, id } = await posted()
  const [audit] = await rows(`select detail from audit_log where institution_id = $1 and action = 'learning.posted'`, [r.id])
  assert.ok(!JSON.stringify(audit).includes('Secret word') && !JSON.stringify(audit).includes('Page four'), JSON.stringify(audit))
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' })
  const [post] = await rows('select withdraw_reason, withdrawn_by from learn_posts where id = $1', [id])
  assert.deepEqual(post, { withdraw_reason: 'set by mistake', withdrawn_by: r.people.teacher.id })
})

test('a promoted class has no diary to post to, and nobody of it is told', async () => {
  const { classChoices, createPost } = await api()
  const r = await classroom()
  const diaryChoice = async () => (await classChoices(r.actor('admin'))).some((c) => c.value === `section:${r.section}`)
  assert.ok(await diaryChoice())
  await rows("update academic_sections set school_promoted_at = now() - interval '2 days' where id = $1", [r.section])
  assert.ok(!(await diaryChoice()))
  await createPost(r.actor('teacher'), homework(r))
  assert.deepEqual(await rows(`select 1 from notifications where institution_id = $1 and module_id = 'learning'`, [r.id]), [])
})

test('correcting the words leaves a due time in a repeated clock hour alone', async () => {
  const { updatePost } = await api()
  const { r, id } = await posted({ timeZone: 'America/New_York' })
  // 01:30 comes twice on 2 November 2031; this is the second one.
  await rows(`update learn_posts set due_at = '2031-11-02T06:30:00Z' where id = $1`, [id])
  await updatePost(r.actor('teacher'), { postId: id, revision: 2, title: 'Other words', dueAt: '2031-11-02T01:30' })
  const [post] = await rows('select due_at from learn_posts where id = $1', [id])
  assert.equal((post!.due_at as Date).toISOString(), '2031-11-02T06:30:00.000Z')
})

test('the classes of the current term are offered first', async () => {
  const { classChoices } = await api()
  const r = await classroom()
  const [term] = await rows(`insert into academic_terms (institution_id, code, name, starts_on, ends_on) values ($1, 'T2', 'Next', current_date + 200, current_date + 300) returning id`, [r.id])
  // The next term's class sorts first by name and starts later: only being current puts the other one first.
  const [course] = await rows(`insert into academic_courses (institution_id, department_id, code, title, credits) values ($1, $2, 'A0', 'Ahead', 3) returning id`, [r.id, r.dept])
  const [ahead] = await rows(`insert into academic_offerings (institution_id, term_id, course_id, section_id, faculty_user_id) values ($1, $2, $3, $4, $5) returning id`, [r.id, term!.id, course!.id, r.section, r.people.teacher.id])
  assert.deepEqual((await classChoices(r.actor('teacher'))).map((c) => c.value), [`offering:${r.offering}`, `offering:${ahead!.id}`])
})

test("a pupil's list runs from the soonest due to the newest lesson", async () => {
  const { createPost, studentPosts } = await api()
  const r = await classroom()
  // The sooner one is posted first, so that newest-first order would put it second.
  await createPost(r.actor('teacher'), homework(r, { title: 'due sooner', dueAt: `${day(2)}T17:00` }))
  await createPost(r.actor('teacher'), homework(r, { title: 'due later', dueAt: `${day(5)}T17:00` }))
  await createPost(r.actor('classTeacher'), diary(r, { title: 'older lesson', forDate: day(-2) }))
  await createPost(r.actor('classTeacher'), diary(r, { title: 'newer lesson', forDate: day(-1) }))
  const titles = (await studentPosts(r.actor('student'), r.people.student.id)).items.map((p) => p.title)
  assert.deepEqual(titles, ['due sooner', 'due later', 'newer lesson', 'older lesson'])
})

test('a tick is shown in words', async () => {
  const { saveTicks } = await api()
  const { pages } = await import('./pages')
  const me = pages.find((p) => p.path === '/me')!
  const { r, id } = await posted()
  const shown = async () => ((await me.load(r.actor('student'), new Request('http://x.example/m/learning/me'))).items as { state: string }[])[0]!.state
  assert.equal(await shown(), 'Not checked yet')
  let was: string | undefined
  for (const [state, words] of [['done', 'Done'], ['not_done', 'Not done'], ['excused', 'Excused']]) {
    await saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: r.people.student.id, state, wasState: was }] })
    was = state
    assert.equal(await shown(), words)
  }
})

test("the zone offered is the person's own last one before the institution's", async () => {
  const { createPost, zoneFor } = await api()
  const { withTenant } = await import('@campusos/db')
  const r = await classroom()
  await createPost(r.actor('teacher'), homework(r, { timeZone: 'Europe/Paris' }))
  await createPost(r.actor('classTeacher'), homework(r, { timeZone: 'Asia/Tokyo' }))
  const offered = (who: 'teacher' | 'admin') => withTenant(r.id, (tx) => zoneFor(tx, r.actor(who)))
  assert.deepEqual([await offered('teacher'), await offered('admin')], ['Europe/Paris', 'Asia/Tokyo'])
})
