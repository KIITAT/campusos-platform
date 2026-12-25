import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient, portalOn } from './fixtures.test'

after(cleanup)

const api = () => import('./api')
type Room = Awaited<ReturnType<typeof classroom>>

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const homework = (r: Room, over: Record<string, unknown> = {}) => ({ target: `offering:${r.offering}`, kind: 'homework', title: 'Sums', body: 'Page 4', forDate: day(0), dueAt: `${day(1)}T17:00`, timeZone: 'UTC', link: 'https://a.example/x', ...over })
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

test("a student sees the class's posts, their own tick and nothing of a classmate", async () => {
  const { classPosts, postView, saveTicks, studentPosts } = await api()
  const { r, id } = await posted()
  await saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: r.people.student.id, state: 'done' }, { studentId: r.people.classmate.id, state: 'excused' }] })
  const list = await studentPosts(r.actor('student'), r.people.student.id)
  assert.deepEqual(list.items.map((p) => [p.postId, p.subject, p.title, p.state]), [[id, 'C1 Course', 'Sums', 'done']])
  assert.match(list.items[0]!.dueText, /17:00 UTC$/)
  const view = await postView(r.actor('student'), id, r.people.classmate.id)
  assert.equal(view.mine, 'done', "a student's studentId is ignored")
  assert.equal(view.roster, undefined)
  for (const seen of [list, view]) {
    const text = JSON.stringify(seen)
    assert.ok(!text.includes(r.people.classmate.id) && !text.includes('Person classmate'), text)
  }
  const staff = await postView(r.actor('teacher'), id)
  assert.deepEqual(staff.roster!.map((s) => [s.studentName, s.state]), [['Person classmate', 'excused'], ['Person student', 'done']])
  const [mine] = await classPosts(r.actor('teacher'), `offering:${r.offering}`)
  assert.deepEqual([mine!.done, mine!.notDone, mine!.excused, mine!.withdrawn], [1, 0, 1, false])
  await assert.rejects(classPosts(r.actor('stranger'), `offering:${r.offering}`), refused(403, 'not_your_class'))
  await assert.rejects(studentPosts(r.actor('classmate'), r.people.student.id))
})

test('a verified guardian sees it, an unverified one and the guardian of an adult student do not', async () => {
  const { postView, saveTicks, studentPosts } = await api()
  const { r, id } = await posted()
  await saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: r.people.student.id, state: 'done' }] })
  const only = await postView(r.actor('parent'), id)
  assert.deepEqual([only.mine, only.studentId], ['done', r.people.student.id])
  assert.equal((await studentPosts({ ...r.actor('parent'), viewerOf: [r.people.student.id] }, r.people.student.id)).items.length, 1)
  await assert.rejects(postView(r.actor('parent'), id, r.people.classmate.id), refused(404, 'no_such_post'))
  await assert.rejects(postView(r.actor('unverified'), id), refused(404, 'no_such_post'))
  await rows(`insert into parent_links (institution_id, parent_id, student_id, relation, verified_at) values ($1, $2, $3, 'mother', now())`, [r.id, r.people.parent.id, r.people.classmate.id])
  const two = await postView(r.actor('parent'), id)
  assert.deepEqual([two.mine, two.studentId, two.chooseChild], [undefined, undefined, true])
  assert.equal((await postView(r.actor('parent'), id, r.people.classmate.id)).mine, null)
  await rows(`update users set date_of_birth = '1990-01-01' where id = any($1)`, [[r.people.student.id, r.people.classmate.id]])
  await assert.rejects(postView(r.actor('parent'), id), refused(404, 'no_such_post'))
})

test('a student of another section gets 404 no_such_post for view and link', async () => {
  const { openLink, postView } = await api()
  const { r, id } = await posted()
  await rows('delete from academic_section_members where section_id = $1 and user_id = $2', [r.section, r.people.student.id])
  for (const who of ['student', 'parent', 'accounts', 'stranger', 'otherHead'] as const) {
    await assert.rejects(postView(r.actor(who), id), refused(404, 'no_such_post'), who)
    await assert.rejects(openLink(r.actor(who), id), refused(404, 'no_such_post'), who)
  }
  const other = await classroom()
  await assert.rejects(postView(other.actor('admin'), id), refused(404, 'no_such_post'))
})

test("a promoted pupil still sees last year's homework", async () => {
  const { postView, studentPosts } = await api()
  const { r, id } = await posted({ forDate: day(-3) })
  await rows('update academic_sections set school_promoted_at = now() where id = $1', [r.section])
  assert.equal((await postView(r.actor('student'), id)).title, 'Sums')
  assert.equal((await studentPosts(r.actor('student'), r.people.student.id)).items.length, 1)
})

test('the link answers 303 to the stored address, and 404 to a stranger', async () => {
  const { openLink, postView, studentPosts, withdrawPost } = await api()
  const { r, id } = await posted()
  for (const who of ['student', 'parent', 'teacher'] as const) {
    const answer = await openLink(r.actor(who), id)
    assert.equal(answer.status, 303)
    assert.equal(answer.headers.get('location'), 'https://a.example/x')
    assert.equal(answer.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(answer.headers.get('cache-control'), 'no-store')
  }
  await assert.rejects(openLink(r.actor('stranger'), id), refused(404, 'no_such_post'))
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' })
  assert.equal((await studentPosts(r.actor('student'), r.people.student.id)).items.length, 0)
  assert.equal((await postView(r.actor('teacher'), id)).withdrawn, true)
})

test('a pupil or guardian with an old link reads that it was withdrawn, and nothing else of it', async () => {
  const { openLink, postView, withdrawPost } = await api()
  const { r, id } = await posted()
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'the reason nobody outside reads' })
  const told = (e: { status?: number; code?: string; message?: string }) => e.status === 410 && e.code === 'post_withdrawn' && e.message === 'The teacher withdrew this.'
  for (const who of ['student', 'parent'] as const) {
    await assert.rejects(postView(r.actor(who), id), told, who)
    await assert.rejects(openLink(r.actor(who), id), told, who)
  }
  await assert.rejects(postView(r.actor('parent'), id, r.people.classmate.id), refused(404, 'no_such_post'))
  for (const who of ['stranger', 'unverified', 'accounts'] as const) await assert.rejects(postView(r.actor(who), id), refused(404, 'no_such_post'), who)
})

test('with the parent portal off a guardian reads nothing and opens no link', async () => {
  const { openLink, postView } = await api()
  const { r, id } = await posted()
  await rows(`update institution_modules set enabled = false where institution_id = $1 and module_id = 'parents'`, [r.id])
  await assert.rejects(postView(r.actor('parent'), id), refused(404, 'no_such_post'))
  await assert.rejects(openLink(r.actor('parent'), id), refused(404, 'no_such_post'))
  assert.equal((await postView(r.actor('student'), id)).title, 'Sums')
})

test('homework still due comes before newer diary entries, and the list says when rows are left out', async () => {
  const { studentPosts } = await api()
  const { r, id } = await posted({ forDate: day(-3) })
  const diaries = (n: number) => rows(`insert into learn_posts (institution_id, space_id, kind, title, for_date, time_zone)
    select institution_id, space_id, 'diary', 'Diary ' || n, current_date, 'UTC' from learn_posts, generate_series(1, $2::int) n where id = $1`, [id, n])
  await diaries(59)
  const full = await studentPosts(r.actor('student'), r.people.student.id)
  assert.deepEqual([full.items.length, full.items[0]!.postId, full.more], [60, id, false])
  await diaries(1)
  const over = await studentPosts(r.actor('student'), r.people.student.id)
  assert.deepEqual([over.items.length, over.items[0]!.postId, over.more], [60, id, true])
})

test('homework for a section is not called a diary', async () => {
  const { createPost, studentPosts } = await api()
  const r = await classroom()
  for (const kind of ['homework', 'diary']) {
    await createPost(r.actor('classTeacher'), homework(r, { target: `section:${r.section}`, kind, dueAt: kind === 'homework' ? `${day(1)}T17:00` : undefined }))
  }
  const { items } = await studentPosts(r.actor('student'), r.people.student.id)
  assert.deepEqual(items.map((p) => [p.kind, p.subject]), [['homework', 'Class homework'], ['diary', 'Class diary']])
})

test('a pupil who left the class is no longer counted', async () => {
  const { classPosts, saveTicks } = await api()
  const { r, id } = await posted()
  await saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: r.people.student.id, state: 'not_done' }, { studentId: r.people.classmate.id, state: 'done' }] })
  await rows('delete from academic_section_members where section_id = $1 and user_id = $2', [r.section, r.people.student.id])
  const [post] = await classPosts(r.actor('teacher'), `offering:${r.offering}`)
  assert.deepEqual([post!.done, post!.notDone], [1, 0])
})

test('posting to a class with no pupils says so', async () => {
  const { createPost } = await api()
  const r = await classroom()
  await rows("update academic_sections set school_promoted_at = now() - interval '2 days' where id = $1", [r.section])
  const nobody = 'No pupil is in this class on that day, so nobody can see it.'
  assert.equal((await createPost(r.actor('teacher'), homework(r))).notice, `Homework posted. ${nobody}`)
  assert.equal((await createPost(r.actor('admin'), homework(r, { kind: 'diary', dueAt: undefined }))).notice, `Diary entry posted. ${nobody}`)
})
