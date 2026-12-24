/** What happens to a hand-in when the pupil changes section (review of cut b, answer 6). */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient, portalOn } from './fixtures.test'

after(cleanup)

const api = () => import('./api')
type Room = Awaited<ReturnType<typeof classroom>>

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const refused = (status: number, code: string) => (e: { status?: number; code?: string }) => e.status === status && e.code === code

async function rows(text: string, values: unknown[] = []) {
  const owner = await ownerClient()
  try {
    return (await owner.query(text, values)).rows
  } finally {
    await owner.end()
  }
}

/** A second section of the same programme, with its own teacher and homework. */
async function otherSection(r: Room) {
  const [s] = await rows(`insert into academic_sections (institution_id, program_id, label, admission_year, class_teacher_id) values ($1, $2, 'B', 2026, $3) returning id`, [r.id, r.program, r.people.stranger.id])
  return s!.id as string
}
const move = (r: Room, to: string) => rows('update academic_section_members set section_id = $2, created_at = now() where user_id = $1', [r.people.student.id, to])

async function moved({ again = false, returned = true } = {}) {
  const { createPost, handIn, returnWork, submissionView } = await api()
  const r = await classroom()
  await portalOn(r.id)
  const { id } = await createPost(r.actor('teacher'), { target: `offering:${r.offering}`, kind: 'homework', title: 'Essay', body: 'The teacher text', link: 'https://a.example/x', forDate: day(0), dueAt: `${day(2)}T17:00`, timeZone: 'UTC', accepts: 'text' })
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'My own words' })
  if (returned) {
    const view = await submissionView(r.actor('teacher'), work)
    await returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, feedback: 'Good start', again })
  }
  const next = await otherSection(r)
  await move(r, next)
  return { r, id, work, next }
}

test('reading follows the hand-in, not the class', async () => {
  const { openLink, postView, studentPosts, submissionView } = await api()
  for (const again of [false, true]) {
    const { r, id, work } = await moved({ again })
    for (const who of ['student', 'parent'] as const) {
      const view = await postView(r.actor(who), id)
      assert.deepEqual([view.title, view.body, view.work!.body, view.work!.feedback], ['Essay', 'The teacher text', 'My own words', 'Good start'], who)
      assert.equal((await submissionView(r.actor(who), work)).body, 'My own words')
      assert.equal((await openLink(r.actor(who), id)).status, 303)
    }
    const list = await studentPosts(r.actor('student'), r.people.student.id)
    assert.deepEqual(list.items.map((i) => [i.postId, i.status]), [[id, again ? 'Returned, try again' : 'Returned']])
    await assert.rejects(postView(r.actor('classmate'), id, r.people.student.id).then((v) => { assert.ok(!JSON.stringify(v).includes('My own words')); throw Object.assign(new Error(), { status: 404, code: 'x' }) }), refused(404, 'x'))
  }
})

test('writing follows the class', async () => {
  const { handIn, postView } = await api()
  for (const state of [{ again: true }, { returned: false }]) {
    const { r, id } = await moved(state)
    await assert.rejects(handIn(r.actor('student'), { postId: id, body: 'changed' }), (e: { status?: number; code?: string; message?: string }) => e.status === 409 && e.code === 'left_class' && e.message === 'You are no longer in this class.')
    assert.equal((await postView(r.actor('student'), id)).canHandIn, false)
    assert.deepEqual((await rows('select body, attempt from learn_submissions where post_id = $1', [id])), [{ body: 'My own words', attempt: 1 }])
  }
})

test('the old teacher sees the hand-in marked as left and can return it; the new teacher does not see it', async () => {
  const { postView, returnWork, submissionView } = await api()
  const { r, id, work } = await moved({ returned: false })
  const staff = await postView(r.actor('teacher'), id)
  assert.deepEqual(staff.works!.filter((w) => w.submissionId).map((w) => [w.studentId, w.leftClass]), [[r.people.student.id, true]])
  assert.deepEqual(staff.roster!.map((p) => p.studentId), [r.people.classmate.id], 'the ticks are for the class')
  const view = await submissionView(r.actor('teacher'), work)
  assert.equal(view.leftClass, true)
  await returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, again: true })
  await assert.rejects(submissionView(r.actor('stranger'), work), refused(404, 'no_such_post'))
  await assert.rejects(postView(r.actor('stranger'), id), refused(404, 'no_such_post'))
})

test('a withdrawn post leaves the pupil their own text and feedback, and none of the teacher\u2019s', async () => {
  const { openLink, postView, returnWork, studentPosts, submissionView, withdrawPost } = await api()
  const { r, id, work } = await moved()
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' })
  for (const who of ['student', 'parent'] as const) {
    const view = await postView(r.actor(who), id)
    assert.deepEqual([view.work!.body, view.work!.feedback, view.withdrawn, view.body, view.linkHost], ['My own words', 'Good start', true, '', null], who)
    const all = JSON.stringify([view, await submissionView(r.actor(who), work), await studentPosts(r.actor('student'), r.people.student.id)])
    assert.ok(!all.includes('Essay') && !all.includes('The teacher text') && !all.includes('set by mistake'), all)
    await assert.rejects(openLink(r.actor(who), id), refused(410, 'post_withdrawn'))
  }
  const open = await moved({ returned: false })
  await withdrawPost(open.r.actor('teacher'), { postId: open.id, reason: 'set by mistake' })
  const view = await submissionView(open.r.actor('teacher'), open.work)
  await assert.rejects(returnWork(open.r.actor('teacher'), { submissionId: open.work, handedInAt: view.handedInAt, again: false }), refused(409, 'withdrawn'))
  // Without a hand-in the answer stays what it was.
  await assert.rejects(postView(open.r.actor('classmate'), open.id), refused(410, 'post_withdrawn'))
})

test('homework set before the pupil joined is neither late nor missing', async () => {
  const { createPost, postView, studentPosts } = await api()
  const r = await classroom()
  const next = await otherSection(r)
  const post = (target: string, who: 'teacher' | 'stranger', over: Record<string, unknown> = {}) =>
    createPost(r.actor(who), { target, kind: 'homework', title: 'Old', forDate: day(-3), dueAt: `${day(1)}T17:00`, timeZone: 'UTC', accepts: 'text', ...over })
  const { id } = await post(`section:${next}`, 'stranger')
  const { id: plain } = await post(`section:${next}`, 'stranger', { accepts: 'none' })
  await rows(`update learn_posts set created_at = now() - interval '2 days' where id = any($1)`, [[id, plain]]).catch(async () => {
    const owner = await ownerClient()
    try {
      await owner.query('set session_replication_role = replica')
      await owner.query(`update learn_posts set created_at = now() - interval '2 days' where id = any($1)`, [[id, plain]])
    } finally {
      await owner.end()
    }
  })
  await move(r, next)
  const words = 'Set before you were added to this class'
  const list = await studentPosts(r.actor('student'), r.people.student.id)
  assert.deepEqual(list.items.map((i) => i.status), [words, words])
  assert.equal((await postView(r.actor('student'), id)).status, words)
  // One set after the joining day is the pupil's as any other.
  const after = await post(`section:${next}`, 'stranger')
  assert.equal((await studentPosts(r.actor('student'), r.people.student.id)).items.find((i) => i.postId === after.id)!.status, 'To hand in')
})
