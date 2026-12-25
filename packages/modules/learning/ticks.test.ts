import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient } from './fixtures.test'

after(cleanup)

const api = () => import('./api')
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
async function posted() {
  const { createPost } = await api()
  const r = await classroom()
  const { id } = await createPost(r.actor('teacher'), { target: `offering:${r.offering}`, kind: 'homework', title: 'Sums', forDate: day(0), dueAt: `${day(1)}T17:00`, timeZone: 'UTC' })
  const student = r.people.student.id
  const stored = async () => (await rows('select student_id, state from learn_ticks where post_id = $1 order by student_id', [id])).map((t) => t.state)
  const audits = () => rows(`select reason, detail from audit_log where institution_id = $1 and action = 'learning.ticked'`, [r.id])
  return { r, id, student, stored, audits }
}

test("a second teacher's tick is not overwritten", async () => {
  const { saveTicks } = await api()
  const { r, id, student, stored } = await posted()
  await saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: student, state: 'done' }] })
  await assert.rejects(saveTicks(r.actor('classTeacher'), { postId: id, rows: [{ studentId: student, state: 'not_done' }] }), refused(409, 'stale_ticks'))
  assert.deepEqual(await stored(), ['done'])
  await assert.rejects(saveTicks(r.actor('stranger'), { postId: id, rows: [{ studentId: student, wasState: 'done' }] }), refused(403, 'not_your_class'))
  await saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: student, wasState: 'done' }] })
  assert.deepEqual(await stored(), [])
})

test('the same wanted state from two pages is no conflict', async () => {
  const { saveTicks } = await api()
  const { r, id, student, stored, audits } = await posted()
  await saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: student, state: 'done' }] })
  await saveTicks(r.actor('classTeacher'), { postId: id, rows: [{ studentId: student, state: 'done' }] })
  assert.deepEqual(await stored(), ['done'])
  const trail = await audits()
  assert.deepEqual(trail.map((a) => a.reason), ['homework ticked'])
  assert.ok(!JSON.stringify(trail).includes(student), 'the trail names no student')
  assert.deepEqual(trail[0]!.detail, { done: 1, not_done: 0, excused: 0, cleared: 0 })
})

test('one bad student id saves nothing', async () => {
  const { saveTicks, withdrawPost } = await api()
  const { r, id, student, stored } = await posted()
  const more = await rows(`insert into users (id, institution_id, role, email, name)
    select gen_random_uuid()::text, $1, 'student', 'extra' || n || '@' || $2 || '.test', 'Extra ' || n from generate_series(1, 29) n returning id`, [r.id, r.slug])
  for (const m of more) await rows('insert into academic_section_members (institution_id, section_id, user_id) values ($1, $2, $3)', [r.id, r.section, m.id])
  const good = [student, ...more.map((m) => m.id as string)].map((studentId) => ({ studentId, state: 'done' }))
  assert.equal(good.length, 30)
  await assert.rejects(saveTicks(r.actor('teacher'), { postId: id, rows: [...good, { studentId: r.people.teacher.id, state: 'done' }] }), refused(404, 'not_in_class'))
  assert.deepEqual(await stored(), [])
  assert.equal((await saveTicks(r.actor('teacher'), { postId: id, rows: good })).notice, 'Saved for 30 students.')
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' })
  await assert.rejects(saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: student, state: 'done' }] }), refused(409, 'withdrawn'))
})

test('the same key saves once', async () => {
  const { saveTicks } = await api()
  const { r, id, student, audits } = await posted()
  const actor = { ...r.actor('teacher'), idempotencyKey: randomUUID() }
  const input = { postId: id, rows: [{ studentId: student, state: 'done' }] }
  assert.deepEqual(await saveTicks(actor, input), { id, notice: 'Saved for 1 student.' })
  assert.deepEqual(await saveTicks(actor, input), { id, notice: 'Saved.' })
  assert.equal((await audits()).length, 1)
})

test('a save that changes nothing says so', async () => {
  const { saveTicks } = await api()
  const { r, id, student } = await posted()
  assert.equal((await saveTicks(r.actor('teacher'), { postId: id, rows: [{ studentId: student }] })).notice, 'No tick changed.')
})
