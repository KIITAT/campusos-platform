import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient, portalOn } from './fixtures.test'
import { localInput, wallClock } from './api/time'

after(cleanup)

const api = () => import('./api')
type Room = Awaited<ReturnType<typeof classroom>>

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const inMinutes = (n: number, zone = 'UTC') => localInput(new Date(Date.now() + n * 60_000), zone)
const homework = (r: Room, over: Record<string, unknown> = {}) => ({ target: `offering:${r.offering}`, kind: 'homework', title: 'Essay', body: 'One page', forDate: day(0), dueAt: `${day(2)}T17:00`, timeZone: 'UTC', accepts: 'text', ...over })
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
  await rows('delete from notifications where institution_id = $1', [r.id])
  return { r, id }
}
/** Moves the class's due time, which the guard allows only the owner to move back. */
const dueWas = async (postId: string, sqlText: string) => {
  const owner = await ownerClient()
  try {
    await owner.query('set session_replication_role = replica')
    await owner.query(`update learn_posts set due_at = ${sqlText} where id = $1`, [postId])
  } finally {
    await owner.end()
  }
}
const sent = (r: Room) => rows(`select user_id, title, body, link from notifications where institution_id = $1 and module_id = 'learning' order by title, user_id`, [r.id])
const hands = (r: Room) => rows('select id, student_id, attempt, body, late, returned_at from learn_submissions where institution_id = $1 order by student_id, attempt', [r.id])

test('a submission after the due time is flagged late, and staff, pupil and guardian see it', async () => {
  const { handIn, postView } = await api()
  const { r, id } = await posted()
  await dueWas(id, `now() - interval '2 minutes'`)
  await handIn(r.actor('student'), { postId: id, body: 'Done' })
  assert.equal((await postView(r.actor('student'), id)).work!.late, true)
  assert.equal((await postView(r.actor('parent'), id)).work!.state, 'Handed in late')
  assert.equal((await postView(r.actor('teacher'), id)).works!.find((w) => w.studentId === r.people.student.id)!.late, true)
})

test('late is counted from the due time in the time zone of the class', async () => {
  const { handIn, postView } = await api()
  // Ahead of UTC by 5:30 and behind it: the wall clock the teacher typed is the class's.
  for (const zone of ['Asia/Kolkata', 'America/Los_Angeles']) {
    const open = await posted({ timeZone: zone, forDate: day(-1), dueAt: inMinutes(30, zone) })
    await handIn(open.r.actor('student'), { postId: open.id, body: 'In time' })
    const view = await postView(open.r.actor('student'), open.id)
    assert.equal(view.work!.late, false, zone)
    assert.ok(view.dueText.endsWith(` ${zone}`))
    assert.equal(view.work!.handedText.slice(0, 13), wallClock(new Date(), zone).slice(0, 13), 'shown in the class zone')
    const over = await posted({ timeZone: zone, forDate: day(-1), dueAt: inMinutes(30, zone) })
    await dueWas(over.id, `now() - interval '1 minute'`)
    await handIn(over.r.actor('student'), { postId: over.id, body: 'Too late' })
    assert.equal((await postView(over.r.actor('student'), over.id)).work!.late, true, zone)
  }
})

test('a classmate, a guardian and a teacher of another class cannot read or hand in for the student', async () => {
  const { handIn, postView, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'My own words' })
  for (const who of ['classmate', 'stranger', 'otherHead', 'accounts', 'unverified'] as const) {
    await assert.rejects(submissionView(r.actor(who), work), refused(404, 'no_such_post'), who)
  }
  assert.ok(!JSON.stringify(await postView(r.actor('classmate'), id)).includes('My own words'))
  await assert.rejects(handIn(r.actor('parent'), { postId: id, body: 'x' }), refused(403, 'forbidden'))
  await assert.rejects(handIn(r.actor('teacher'), { postId: id, body: 'x' }), refused(403, 'forbidden'))
  const view = await submissionView(r.actor('teacher'), work)
  await assert.rejects(returnWork(r.actor('stranger'), { submissionId: work, handedInAt: view.handedInAt, again: false }), refused(403, 'not_your_class'))
  assert.equal((await hands(r)).length, 1)
  assert.equal((await submissionView(r.actor('parent'), work)).body, 'My own words')
  const owner = await ownerClient()
  try {
    await owner.query(`update institution_modules set enabled = false where institution_id = $1 and module_id = 'parents'`, [r.id])
  } finally {
    await owner.end()
  }
  await assert.rejects(submissionView(r.actor('parent'), work), refused(404, 'no_such_post'), 'portal off')
})

test('the teacher cannot return a text that changed since they opened it', async () => {
  const { handIn, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'First' })
  const opened = await submissionView(r.actor('teacher'), work)
  await handIn(r.actor('student'), { postId: id, body: 'Second', ...(await shown(r, id)) })
  await assert.rejects(returnWork(r.actor('teacher'), { submissionId: work, handedInAt: opened.handedInAt, again: false }), refused(409, 'changed_since'))
  assert.equal((await hands(r))[0]!.returned_at, null)
})

/** Runs `first` in a transaction of its own that stays open until `second` has had time to wait for it. */
async function race<T>(institutionId: string, first: string, second: () => Promise<T>) {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  let release!: () => void
  let held!: () => void
  const holding = new Promise<void>((resolve) => { held = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const one = withTenant(institutionId, async (tx) => { await tx.execute(sql.raw(first)); held(); await gate })
  await Promise.race([holding, one])
  const two = second().then((value) => ({ value, error: undefined }), (error: { code?: string }) => ({ value: undefined, error }))
  const early = await Promise.race([two.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))])
  release()
  await one
  return { early, ...(await two) }
}

test("a return waits for the pupil's replacement and is then refused", async () => {
  const { handIn, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'First' })
  const opened = await submissionView(r.actor('teacher'), work)
  const out = await race(r.id, `update learn_submissions set body = 'Second' where id = '${work}'`,
    () => returnWork(r.actor('teacher'), { submissionId: work, handedInAt: opened.handedInAt, again: false }))
  assert.equal(out.early, 'waiting')
  assert.equal(out.error?.code, 'changed_since')
})

test('two first hand-ins at once: one is stored, the other is told to reload', async () => {
  const { handIn } = await api()
  const { r, id } = await posted()
  const out = await race(r.id, `insert into learn_submissions (institution_id, post_id, student_id, attempt, body) values ('${r.id}', '${id}', '${r.people.student.id}', 1, 'one')`,
    () => handIn(r.actor('student'), { postId: id, body: 'two' }))
  assert.equal(out.early, 'waiting')
  assert.equal(out.error?.code, 'changed_since')
  assert.deepEqual((await hands(r)).map((h) => h.body), ['one'])
})

test('a hand-in waits for a withdrawal under way and is then refused', async () => {
  const { handIn } = await api()
  const { r, id } = await posted()
  const out = await race(r.id, `update learn_posts set withdrawn_at = now(), withdraw_reason = 'set by mistake' where id = '${id}'`,
    () => handIn(r.actor('student'), { postId: id, body: 'x' }))
  assert.equal(out.early, 'waiting')
  assert.equal(out.error?.code, 'withdrawn')
  assert.equal((await hands(r)).length, 0)
})

test('feedback is invisible until returned, on every way in', async () => {
  const { handIn, postView, returnWork, studentPosts, submissionView } = await api()
  const { r, id } = await posted()
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'Done' })
  await rows(`update learn_submissions set returned_at = null where id = $1`, [work])
  const everything = async () => JSON.stringify([
    await postView(r.actor('student'), id), await postView(r.actor('parent'), id), await submissionView(r.actor('student'), work),
    await submissionView(r.actor('parent'), work), await studentPosts(r.actor('student'), r.people.student.id),
  ])
  assert.ok(!(await everything()).includes('"feedback"'), await everything())
  const view = await submissionView(r.actor('teacher'), work)
  await returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, feedback: 'Show your working', again: false })
  assert.equal((await postView(r.actor('student'), id)).work!.feedback, 'Show your working')
  assert.equal((await postView(r.actor('parent'), id)).work!.feedback, 'Show your working')
  assert.deepEqual(await sent(r), [{ user_id: r.people.student.id, title: 'Work returned', body: 'A teacher returned your work. Open your homework list to see it.', link: '/m/learning/me' }])
  await assert.rejects(returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, again: false }), refused(409, 'already_returned'))
  await assert.rejects(handIn(r.actor('student'), { postId: id, body: 'more' }), refused(409, 'already_returned'))
})

test('the same key hands in once', async () => {
  const { handIn } = await api()
  const { r, id } = await posted()
  const actor = { ...r.actor('student'), idempotencyKey: 'hand-in-key-1' }
  const first = await handIn(actor, { postId: id, body: 'Done' })
  assert.equal((await handIn(actor, { postId: id, body: 'Done' })).id, first.id)
  assert.equal((await hands(r)).length, 1)
})

test('replace, return with another try, hand in again', async () => {
  const { handIn, postView, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'Draft' })
  assert.equal((await handIn(r.actor('student'), { postId: id, body: 'Better', ...(await shown(r, id)) })).id, work)
  const view = await submissionView(r.actor('teacher'), work)
  await returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, feedback: 'Once more', again: true })
  assert.equal((await postView(r.actor('student'), id)).work!.state, 'Returned, try again')
  assert.equal((await postView(r.actor('student'), id)).canHandIn, true)
  await handIn(r.actor('student'), { postId: id, body: 'Again', ...(await shown(r, id)) })
  assert.deepEqual((await hands(r)).map((h) => [h.attempt, h.body]), [[1, 'Better'], [2, 'Again']])
  assert.equal((await postView(r.actor('student'), id)).work!.state, 'Handed in')
})

test('an extension helps one student only, also after the due time', async () => {
  const { grantExtension, handIn, postView } = await api()
  const { r, id } = await posted({ cutoffAt: `${day(3)}T17:00` })
  await dueWas(id, `now() - interval '2 hours', cutoff_at = now() - interval '1 hour'`)
  await assert.rejects(handIn(r.actor('student'), { postId: id, body: 'x' }), refused(409, 'closed'))
  await grantExtension(r.actor('teacher'), { postId: id, studentId: r.people.student.id, dueAt: inMinutes(60), reason: 'was in hospital' })
  const told = await sent(r)
  assert.deepEqual(told, [{ user_id: r.people.student.id, title: 'More time', body: 'You have more time for a piece of homework. Open your homework list to see the new time.', link: '/m/learning/me' }])
  assert.equal((await postView(r.actor('student'), id)).canHandIn, true)
  await handIn(r.actor('student'), { postId: id, body: 'x' })
  assert.equal((await postView(r.actor('student'), id)).work!.late, false)
  await assert.rejects(handIn(r.actor('classmate'), { postId: id, body: 'x' }), refused(409, 'closed'))
  const [trail] = await rows(`select reason, detail from audit_log where institution_id = $1 and action = 'learning.extended'`, [r.id])
  assert.ok(!JSON.stringify(trail).includes('hospital'))
})

test('an extension is refused in the past, when earlier than one given, and without hand-ins', async () => {
  const { createPost, grantExtension } = await api()
  const { r, id } = await posted()
  const give = (postId: string, dueAt: string, who: 'teacher' | 'stranger' = 'teacher') =>
    grantExtension(r.actor(who), { postId, studentId: r.people.student.id, dueAt, reason: 'was in hospital' })
  await assert.rejects(give(id, `${day(1)}T10:00`), refused(400, 'due_in_past'))
  await assert.rejects(give(id, `${day(5)}T10:00`, 'stranger'), refused(403, 'not_your_class'))
  await give(id, `${day(5)}T10:00`)
  await assert.rejects(give(id, `${day(4)}T10:00`), refused(409, 'extension_only_later'))
  await give(id, `${day(6)}T10:00`)
  const none = await createPost(r.actor('teacher'), homework(r, { accepts: 'none' }))
  await assert.rejects(give(none.id, `${day(5)}T10:00`), refused(409, 'not_open'))
})

test('an extension for a student of another class or another institution is refused', async () => {
  const { grantExtension } = await api()
  const { r, id } = await posted()
  const other = await classroom()
  for (const studentId of [other.people.student.id, r.people.parent.id]) {
    await assert.rejects(grantExtension(r.actor('teacher'), { postId: id, studentId, dueAt: `${day(5)}T10:00`, reason: 'was in hospital' }), refused(404, 'not_in_class'))
  }
  assert.equal((await rows('select 1 from learn_extensions where institution_id = $1', [r.id])).length, 0)
  assert.equal((await sent(r)).length, 0)
})

test('handing in is refused where nothing is handed in, and after a withdrawal', async () => {
  const { handIn, withdrawPost } = await api()
  const none = await posted({ accepts: 'none' })
  await assert.rejects(handIn(none.r.actor('student'), { postId: none.id, body: 'x' }), refused(409, 'not_open'))
  const gone = await posted()
  await withdrawPost(gone.r.actor('teacher'), { postId: gone.id, reason: 'set by mistake' })
  await assert.rejects(handIn(gone.r.actor('student'), { postId: gone.id, body: 'x' }), refused(409, 'withdrawn'))
})

test('the rules of the last time to hand in, and of turning hand-ins off', async () => {
  const { createPost, handIn, updatePost } = await api()
  const { r, id } = await posted()
  const invalid = (field: string) => (e: { name?: string; issues?: { path: unknown[] }[] }) => e.name === 'ZodError' && e.issues?.[0]?.path[0] === field
  await assert.rejects(createPost(r.actor('teacher'), homework(r, { cutoffAt: `${day(1)}T10:00` })), refused(400, 'cutoff_before_due'))
  await assert.rejects(createPost(r.actor('teacher'), homework(r, { accepts: 'none', cutoffAt: `${day(4)}T10:00` })), invalid('cutoffAt'))
  await assert.rejects(createPost(r.actor('classTeacher'), homework(r, { target: `section:${r.section}`, kind: 'diary', dueAt: undefined })), invalid('accepts'))
  let revision = 1
  const change = async (over: Record<string, unknown>) => {
    await updatePost(r.actor('teacher'), { postId: id, revision, title: 'Essay', dueAt: `${day(2)}T17:00`, ...over })
    revision++
  }
  await assert.rejects(change({ cutoffAt: `${day(4)}T10:00` }), refused(409, 'cutoff_only_later'))
  await change({ accepts: 'none' })
  await change({ accepts: 'text', cutoffAt: `${day(4)}T10:00` })
  await assert.rejects(change({ cutoffAt: `${day(3)}T10:00` }), refused(409, 'cutoff_only_later'))
  await assert.rejects(change({ dueAt: `${day(5)}T10:00`, cutoffAt: `${day(4)}T10:00` }), refused(400, 'cutoff_before_due'))
  await change({ cutoffAt: `${day(6)}T10:00` })
  await handIn(r.actor('student'), { postId: id, body: 'x' })
  await assert.rejects(change({ accepts: 'none' }), refused(409, 'has_hand_ins'))
  // A correction that says nothing of hand-ins changes nothing of them (NEW-2238).
  const last = async () => (await rows('select accepts, cutoff_at from learn_posts where id = $1', [id]))[0]!
  await change({ title: 'Essay, part 2' })
  assert.equal((await last()).accepts, 'text')
  assert.equal(localInput((await last()).cutoff_at as Date, 'UTC'), `${day(6)}T10:00`)
  // The form says both, and an emptied last time removes it.
  await change({ title: 'Essay, part 2', accepts: 'text' })
  assert.deepEqual(await last(), { accepts: 'text', cutoff_at: null })
})

test('the pupil list says what is to be handed in and what was', async () => {
  const { handIn, studentPosts } = await api()
  const { r, id } = await posted()
  const state = async () => (await studentPosts(r.actor('student'), r.people.student.id)).items.find((i) => i.postId === id)!.status
  assert.equal(await state(), 'To hand in')
  await handIn(r.actor('student'), { postId: id, body: 'x' })
  assert.equal(await state(), 'Handed in')
})

test('a browser line break counts once, in the work and in the feedback (NEW-2228)', async () => {
  const { handIn, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  // A form sends every line break as two characters.
  const body = `${'a'.repeat(39)}\r\n`.repeat(240) + 'b'.repeat(400)
  const { id: work } = await handIn(r.actor('student'), { postId: id, body })
  assert.equal((await hands(r))[0]!.body, body.replaceAll('\r\n', '\n'))
  const view = await submissionView(r.actor('teacher'), work)
  await returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, feedback: `${'c'.repeat(98)}\r\n`.repeat(40) + 'd', again: false })
  assert.equal((await submissionView(r.actor('student'), work)).feedback!.length, 99 * 40 + 1)
})

/** What the box's hidden fields held when the page was drawn: the newest hand-in's time and the attempt it writes. */
async function shown(r: Room, postId: string) {
  const { postView } = await api()
  const view = await postView(r.actor('student'), postId)
  return { handedInAt: view.work?.handedInAt, attempt: view.work ? view.work.attempt + (view.work.returned ? 1 : 0) : 1 }
}

test('an older tab does not replace newer work (NEW-2229)', async () => {
  const { handIn } = await api()
  const { r, id } = await posted()
  const before = await shown(r, id)
  await handIn(r.actor('student'), { postId: id, body: 'Draft', ...before })
  await assert.rejects(handIn(r.actor('student'), { postId: id, body: 'From a page with nothing on it', ...before }), refused(409, 'changed_since'))
  const old = await shown(r, id)
  await handIn(r.actor('student'), { postId: id, body: 'Final', ...old })
  await assert.rejects(handIn(r.actor('student'), { postId: id, body: 'Old draft', ...old }), refused(409, 'changed_since'))
  assert.deepEqual((await hands(r)).map((h) => h.body), ['Final'])
})

test('a page opened before the return with another try hands in nothing (NEW-2229)', async () => {
  const { handIn, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'Draft' })
  const old = await shown(r, id)
  const view = await submissionView(r.actor('teacher'), work)
  await returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, feedback: 'Once more', again: true })
  await assert.rejects(handIn(r.actor('student'), { postId: id, body: 'Draft', ...old }), refused(409, 'changed_since'))
  assert.equal((await hands(r)).length, 1)
  await handIn(r.actor('student'), { postId: id, body: 'Second try', ...(await shown(r, id)) })
  assert.deepEqual((await hands(r)).map((h) => [h.attempt, h.body]), [[1, 'Draft'], [2, 'Second try']])
})

test('two replacements at once from the same page: the second is told to reload (NEW-2229)', async () => {
  const { handIn } = await api()
  const { r, id } = await posted()
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'First' })
  const old = await shown(r, id)
  const out = await race(r.id, `update learn_submissions set body = 'Second' where id = '${work}'`,
    () => handIn(r.actor('student'), { postId: id, body: 'Third', ...old }))
  assert.equal(out.early, 'waiting')
  assert.equal(out.error?.code, 'changed_since')
  assert.equal((await hands(r))[0]!.body, 'Second')
})

test('more time given clears the late mark of the work that waits, and of no other (NEW-2232)', async () => {
  const { grantExtension, handIn, postView } = await api()
  const { r, id } = await posted()
  await handIn(r.actor('student'), { postId: id, body: 'On time' })
  await dueWas(id, `now() - interval '2 minutes'`)
  await handIn(r.actor('student'), { postId: id, body: 'One comma changed', ...(await shown(r, id)) })
  await handIn(r.actor('classmate'), { postId: id, body: 'Also late' })
  assert.equal((await postView(r.actor('student'), id)).work!.late, true)
  await grantExtension(r.actor('teacher'), { postId: id, studentId: r.people.student.id, dueAt: inMinutes(60), reason: 'was in hospital' })
  const work = (await postView(r.actor('student'), id)).work!
  assert.deepEqual([work.late, work.state, work.body], [false, 'Handed in', 'One comma changed'])
  assert.equal((await postView(r.actor('classmate'), id)).work!.late, true)
})

test('nothing more is written about an erased pupil (NEW-2231)', async () => {
  const { eraseSubject } = await import('@campusos/db')
  const { grantExtension, handIn, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  const { id: other } = await handIn(r.actor('classmate'), { postId: id, body: 'Classmate words' })
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'Student words' })
  const opened = await submissionView(r.actor('teacher'), work)
  await eraseSubject(r.id, r.people.student.id, { actorId: r.people.admin.id, reason: 'test erasure' })
  await assert.rejects(returnWork(r.actor('teacher'), { submissionId: work, handedInAt: opened.handedInAt, feedback: 'Asha did well', again: false }), refused(409, 'erased'))
  await assert.rejects(grantExtension(r.actor('teacher'), { postId: id, studentId: r.people.student.id, dueAt: `${day(5)}T10:00`, reason: 'was in hospital' }), refused(404, 'not_in_class'))
  assert.equal((await submissionView(r.actor('teacher'), other)).nextId, undefined)
  const { pages } = await import('./pages')
  const page = pages.find((p) => p.path === '/work')!
  const sections = page.sections(await page.load(r.actor('teacher'), new Request(`http://x.example/m/learning/work?submissionId=${work}`)))
  assert.ok(!sections.some((x) => x.kind === 'form'), 'no Return form')
  assert.equal((await sent(r)).length, 0)
  assert.equal((await rows('select feedback from learn_submissions where id = $1', [work]))[0]!.feedback, null)
})

test('no more time for work returned for good (NEW-2238)', async () => {
  const { grantExtension, handIn, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'Done' })
  const view = await submissionView(r.actor('teacher'), work)
  await returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, again: false })
  await rows('delete from notifications where institution_id = $1', [r.id])
  await assert.rejects(grantExtension(r.actor('teacher'), { postId: id, studentId: r.people.student.id, dueAt: `${day(5)}T10:00`, reason: 'was in hospital' }), refused(409, 'already_returned'))
  assert.equal((await sent(r)).length, 0)
  const { pages } = await import('./pages')
  const page = pages.find((p) => p.path === '/item')!
  const sections = page.sections(await page.load(r.actor('teacher'), new Request(`http://x.example/m/learning/item?postId=${id}`)))
  const more = sections.find((x) => x.kind === 'form' && x.title === 'More time')
  assert.ok(more?.kind === 'form')
  assert.deepEqual((more.fields.find((f) => f.name === 'studentId')!.options as { value: string }[]).map((o) => o.value), [r.people.classmate.id])
})

test('work that waits stays on the pupil list however old it is (NEW-2238)', async () => {
  const { handIn, studentPosts } = await api()
  const { r, id } = await posted()
  await handIn(r.actor('student'), { postId: id, body: 'Done' })
  await dueWas(id, `now() - interval '20 days', for_date = current_date - 30`)
  const list = async () => (await studentPosts(r.actor('student'), r.people.student.id)).items.map((i) => i.postId)
  assert.deepEqual(await list(), [id])
})

/** Seconds of the clock matter below: wait out the last of a minute, so it cannot turn in the middle of a test. */
async function earlyInTheMinute() {
  while (new Date().getSeconds() >= 45 || new Date().getSeconds() < 1) await new Promise((resolve) => setTimeout(resolve, 500))
}

test("a later due time for the class clears the late mark of the work it now covers, and of no other (NEW-2262)", async () => {
  const { handIn, postView, returnWork, submissionView, updatePost } = await api()
  const { r, id } = await posted()
  await dueWas(id, `now() - interval '1 hour'`)
  await handIn(r.actor('student'), { postId: id, body: 'Late, waiting' })
  const { id: returned } = await handIn(r.actor('classmate'), { postId: id, body: 'Late, returned' })
  const view = await submissionView(r.actor('teacher'), returned)
  await returnWork(r.actor('teacher'), { submissionId: returned, handedInAt: view.handedInAt, again: false })
  const change = (revision: number, dueAt: string) => updatePost(r.actor('teacher'), { postId: id, revision, title: 'Essay', body: 'One page', dueAt, accepts: 'text' })
  const late = async (who: 'student' | 'classmate') => (await postView(r.actor(who), id)).work!.late
  const revision = async () => (await postView(r.actor('teacher'), id)).revision

  // Later, but still before the work was handed in: it stays late.
  await change(await revision(), inMinutes(-30))
  assert.equal(await late('student'), true)
  await change(await revision(), inMinutes(60))
  assert.equal(await late('student'), false)
  assert.equal((await postView(r.actor('student'), id)).work!.state, 'Handed in')
  assert.equal(await late('classmate'), true, 'returned work is final')
})

test('a due time moved to the very minute of a late hand-in clears the mark: minutes are compared, not seconds (NEW-2300)', async () => {
  const { handIn, postView, updatePost } = await api()
  const { r, id } = await posted()
  await dueWas(id, `now() - interval '1 hour'`)
  const { id: submission } = await handIn(r.actor('student'), { postId: id, body: 'Late, waiting' })
  // The form sends a minute. The hand-in was seconds into that minute, so a comparison to the second would keep it late.
  const [hand] = await rows('select handed_in_at from learn_submissions where id = $1', [submission])
  const { revision } = await postView(r.actor('teacher'), id)
  await updatePost(r.actor('teacher'), { postId: id, revision, title: 'Essay', body: 'One page', dueAt: localInput(hand!.handed_in_at as Date, 'UTC'), accepts: 'text' })
  assert.equal((await postView(r.actor('student'), id)).work!.late, false)
})

test('withdrawn homework leaves the pupil list, waiting work or not (NEW-2264)', async () => {
  const { handIn, studentPosts, withdrawPost } = await api()
  const { r, id } = await posted()
  await handIn(r.actor('student'), { postId: id, body: 'Done' })
  await dueWas(id, `now() - interval '300 days', for_date = current_date - 300`)
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' })
  assert.deepEqual((await studentPosts(r.actor('student'), r.people.student.id)).items, [])
})

test('the last time to hand in closes at the end of its minute, as late does (NEW-2264)', async () => {
  const { handIn, postView, studentPosts } = await api()
  await earlyInTheMinute()
  const now = await posted()
  await dueWas(now.id, `date_trunc('minute', now()), cutoff_at = date_trunc('minute', now())`)
  const me = now.r.actor('student')
  assert.equal((await postView(me, now.id)).canHandIn, true)
  assert.equal((await studentPosts(me, me.id)).items[0]!.status, 'To hand in')
  await handIn(me, { postId: now.id, body: 'At the last minute' })
  assert.equal((await postView(me, now.id)).work!.late, false)

  const gone = await posted()
  await dueWas(gone.id, `date_trunc('minute', now()) - interval '1 minute', cutoff_at = date_trunc('minute', now()) - interval '1 minute'`)
  const other = gone.r.actor('student')
  assert.equal((await postView(other, gone.id)).canHandIn, false)
  assert.equal((await studentPosts(other, other.id)).items[0]!.status, undefined)
  await assert.rejects(handIn(other, { postId: gone.id, body: 'Too late' }), refused(409, 'closed'))
})

test('two second attempts at once: the one that loses is not told it was returned (NEW-2264)', async () => {
  const { handIn, returnWork, submissionView } = await api()
  const { r, id } = await posted()
  const { id: first } = await handIn(r.actor('student'), { postId: id, body: 'First' })
  const view = await submissionView(r.actor('teacher'), first)
  await returnWork(r.actor('teacher'), { submissionId: first, handedInAt: view.handedInAt, again: true })
  const page = await shown(r, id)
  // Holds the returned row, as a hand-in under way does, and stores the second attempt.
  const out = await race(r.id, `with held as (select id from learn_submissions where id = '${first}' for update)
    insert into learn_submissions (institution_id, post_id, student_id, attempt, body) select '${r.id}', '${id}', '${r.people.student.id}', 2, 'one' from held`,
    () => handIn(r.actor('student'), { postId: id, body: 'two', ...page }))
  assert.equal(out.early, 'waiting')
  assert.equal(out.error?.code, 'changed_since')
  assert.equal((await hands(r)).length, 2)
})
