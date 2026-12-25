import { sql } from 'drizzle-orm'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { notify } from '@campusos/module-notices/api'
import { learnKeys } from '../schema'
import { portalOn, pupils } from './alerts'
import { ERASED, LearnError, MODULE, loadPost, noPost, notYourClass, refusing, teachesTarget, tenantOf, who, type Actor, type PostRow, type Tx } from './core'
import { dueInstant } from './posts'
import { extensionSchema, handInSchema, returnSchema } from './schemas'
import { wallClock } from './time'

type Result = { id: string; notice: string }

/** A student's newest attempt at one homework. */
export interface Work {
  submissionId: string
  attempt: number
  body: string
  handedInAt: string
  handedText: string
  late: boolean
  returned: boolean
  again: boolean
  state: string
  /** Present only once the work is returned, for everybody who is not its teacher (D2731). */
  feedback?: string
}

export interface SubmissionView extends Work {
  postId: string
  studentId: string
  studentName: string
  title: string
  withdrawn: boolean
  /** The attempts before this one, the newest first. */
  earlier: Work[]
  /** Staff only: the student has changed class since, was erased, and the next hand-in to look at. */
  leftClass?: boolean
  erased?: boolean
  nextId?: string
}

export const stateWords = (w: { returned: boolean; again: boolean; late: boolean }) =>
  w.returned ? (w.again ? 'Returned, try again' : 'Returned') : w.late ? 'Handed in late' : 'Handed in'

type Row = { id: string; student_id: string; attempt: number; body: string; handed_in_at: string; late: boolean; feedback: string | null; again: boolean; returned_at: string | null }

function workOf(r: Row, timeZone: string): Work {
  const returned = r.returned_at !== null
  const at = new Date(r.handed_in_at)
  return {
    submissionId: r.id,
    attempt: r.attempt,
    body: r.body,
    handedInAt: at.toISOString(),
    handedText: `${wallClock(at, timeZone)} ${timeZone}`,
    late: r.late,
    returned,
    again: r.again,
    state: stateWords({ returned, again: r.again, late: r.late }),
    ...(returned && r.feedback ? { feedback: r.feedback } : {}),
  }
}

const columns = sql`id, student_id, attempt, body, handed_in_at, late, feedback, again, returned_at`

/** The newest attempt of each student, for the teacher's list: no text and no feedback, which it does not show. */
export async function latestWork(tx: Tx, post: PostRow): Promise<Map<string, Work>> {
  const found = await tx.execute<Row>(sql`select distinct on (student_id) id, student_id, attempt, '' as body, handed_in_at, late, null as feedback, again, returned_at
    from learn_submissions where post_id = ${post.id} order by student_id, attempt desc`)
  return new Map(found.rows.map((r) => [r.student_id, workOf(r, post.timeZone)]))
}

/** Every attempt of one student, the newest first. */
export async function attemptsOf(tx: Tx, post: PostRow, studentId: string): Promise<Work[]> {
  const found = await tx.execute<Row>(sql`select ${columns} from learn_submissions where post_id = ${post.id} and student_id = ${studentId} order by attempt desc`)
  return found.rows.map((r) => workOf(r, post.timeZone))
}

/** Is the student in the post's class on its lesson day, today? Writing follows the class. */
export async function inClass(tx: Tx, post: PostRow, studentId: string): Promise<boolean> {
  const found = await tx.execute(sql`select 1 from (${pupils(post.sectionId, post.forDate)}) p where p.user_id = ${studentId}`)
  return found.rows.length > 0
}

/** The student's own later due time, if they were given one. */
export async function extensionOf(tx: Tx, postId: string, studentId: string): Promise<Date | null> {
  const [found] = (await tx.execute<{ due_at: string }>(sql`select due_at from learn_extensions where post_id = ${postId} and student_id = ${studentId}`)).rows
  return found ? new Date(found.due_at) : null
}

export async function handIn(actor: Actor, input: unknown): Promise<Result> {
  const data = handInSchema.parse(input)
  const tenant = tenantOf(actor)
  const done = (id: string): Result => ({ id, notice: 'Handed in.' })
  return refusing(() => withTenant(tenant, async (tx) => {
    const { value } = await withIdempotencyKey(
      tx,
      learnKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'hand-in', key: actor.idempotencyKey, request: data },
      async () => {
        const me = await tx.execute(sql`select 1 from users where id = ${actor.id} and role = 'student' and erased_at is null`)
        if (actor.role !== 'student' || me.rows.length === 0) throw new LearnError(403, 'forbidden', 'Not permitted.')
        const post = await loadPost(tx, data.postId, 'share')
        const member = await inClass(tx, post, actor.id)
        const [newest] = (await tx.execute<Row>(sql`select ${columns} from learn_submissions where post_id = ${post.id} and student_id = ${actor.id}
          order by attempt desc limit 1 for update`)).rows
        if (!member) throw newest ? new LearnError(409, 'left_class', 'You are no longer in this class.') : noPost()
        if (post.withdrawnAt) throw new LearnError(409, 'withdrawn', 'This was withdrawn and cannot be changed.')
        if (post.accepts === 'none') throw new LearnError(409, 'not_open', 'Nothing is handed in for this homework.')
        if (newest && newest.returned_at !== null && !newest.again) throw new LearnError(409, 'already_returned', 'Your teacher has already returned this.')
        // The page must have shown the hand-in that is here now, or an older tab would write over newer work.
        const writes = newest ? newest.attempt + (newest.returned_at === null ? 0 : 1) : 1
        const seen = data.handedInAt === undefined ? null : Date.parse(data.handedInAt)
        if (data.attempt !== writes || seen !== (newest ? new Date(newest.handed_in_at).getTime() : null)) {
          throw new LearnError(409, 'changed_since', 'Someone changed this since you opened it. Reload the page.')
        }
        if (newest && newest.returned_at === null) {
          await tx.execute(sql`update learn_submissions set body = ${data.body} where id = ${newest.id}`)
          return done(newest.id)
        }
        const made = await tx.execute<{ id: string }>(sql`insert into learn_submissions (institution_id, post_id, student_id, attempt, body)
          values (${tenant}, ${post.id}, ${actor.id}, ${writes}, ${data.body}) returning id`)
        return done(made.rows[0]!.id)
      },
      async (id) => done(id),
    )
    return value
  }))
}

/** One hand-in with its post, or 404. */
async function loadWork(tx: Tx, submissionId: string, lock = false) {
  const [found] = (await tx.execute<{ post_id: string }>(sql`select post_id from learn_submissions where id = ${submissionId}`)).rows
  if (!found) throw noPost()
  // The post first, then the hand-in: the order a hand-in takes them in.
  const post = await loadPost(tx, found.post_id, lock ? 'share' : false)
  const [row] = (await tx.execute<Row>(sql`select ${columns} from learn_submissions where id = ${submissionId} ${sql.raw(lock ? 'for update' : '')}`)).rows
  if (!row) throw noPost()
  return { post, row }
}

async function erased(tx: Tx, studentId: string): Promise<boolean> {
  const found = await tx.execute(sql`select 1 from users where id = ${studentId} and erased_at is not null`)
  return found.rows.length > 0
}

export async function returnWork(actor: Actor, input: unknown): Promise<Result> {
  const data = returnSchema.parse(input)
  const tenant = tenantOf(actor)
  return refusing(() => withTenant(tenant, async (tx) => {
    const { post, row } = await loadWork(tx, data.submissionId, true)
    if (!(await teachesTarget(tx, actor, post.target))) throw notYourClass()
    if (post.withdrawnAt) throw new LearnError(409, 'withdrawn', 'This was withdrawn and cannot be changed.')
    if (await erased(tx, row.student_id)) throw new LearnError(409, 'erased', ERASED)
    if (row.returned_at !== null) throw new LearnError(409, 'already_returned', 'This has already been returned.')
    if (new Date(row.handed_in_at).getTime() !== Date.parse(data.handedInAt)) {
      throw new LearnError(409, 'changed_since', 'Someone changed this since you opened it. Reload the page.')
    }
    await tx.execute(sql`update learn_submissions set returned_at = now(), returned_by = ${actor.id}, feedback = ${data.feedback || null}, again = ${data.again}
      where id = ${row.id}`)
    // No student id and no feedback: the trail outlives the 400 days of the work (D2744).
    await audit(tx, { ...who(actor, tenant), action: 'learning.returned', entity: 'learn_submissions', entityId: row.id, reason: 'work returned', detail: { postId: post.id, again: data.again } })
    await notify(tx, tenant, { moduleId: MODULE, userIds: [row.student_id], title: 'Work returned', body: 'A teacher returned your work. Open your homework list to see it.', link: '/m/learning/me' })
    return { id: row.id, notice: 'Returned.' }
  }))
}

export async function grantExtension(actor: Actor, input: unknown): Promise<Result> {
  const data = extensionSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const post = await loadPost(tx, data.postId, true)
    if (!(await teachesTarget(tx, actor, post.target))) throw notYourClass()
    if (post.withdrawnAt) throw new LearnError(409, 'withdrawn', 'This was withdrawn and cannot be changed.')
    if (post.accepts === 'none') throw new LearnError(409, 'not_open', 'Nothing is handed in for this homework.')
    if (!(await inClass(tx, post, data.studentId))) throw new LearnError(404, 'not_in_class', 'A listed student is not in this class.')
    const [newest] = await attemptsOf(tx, post, data.studentId)
    if (newest?.returned && !newest.again) throw new LearnError(409, 'already_returned', 'This has already been returned.')
    const dueAt = dueInstant(data.dueAt, post.timeZone)
    if (dueAt.getTime() <= Math.max(Date.now(), post.dueAt!.getTime())) {
      throw new LearnError(400, 'due_in_past', 'Choose a time after the due time of the class, and ahead of now.')
    }
    const given = await extensionOf(tx, post.id, data.studentId)
    if (given && dueAt <= given) throw new LearnError(409, 'extension_only_later', 'This student already has more time than that. Choose a later time.')
    await tx.execute(sql`insert into learn_extensions (institution_id, post_id, student_id, due_at, reason, granted_by)
      values (${tenant}, ${post.id}, ${data.studentId}, ${dueAt.toISOString()}, ${data.reason}, ${actor.id})
      on conflict (post_id, student_id) do update set due_at = excluded.due_at, reason = excluded.reason, granted_by = excluded.granted_by, created_at = now()`)
    // Work that waits and was handed in by the new time is no longer late (NEW-2232). The guard allows only this.
    await tx.execute(sql`update learn_submissions set late = false where post_id = ${post.id} and student_id = ${data.studentId}
      and late and returned_at is null and date_trunc('minute', handed_in_at) <= ${dueAt.toISOString()}`)
    // The teacher's own reason stays on the extension only.
    await audit(tx, { ...who(actor, tenant), action: 'learning.extended', entity: 'learn_posts', entityId: post.id, reason: 'more time given', detail: { studentId: data.studentId, dueAt: dueAt.toISOString() } })
    await notify(tx, tenant, { moduleId: MODULE, userIds: [data.studentId], title: 'More time', body: 'You have more time for a piece of homework. Open your homework list to see the new time.', link: '/m/learning/me' })
    return { id: post.id, notice: 'More time given.' }
  })
}

/** Is this person a verified guardian of the student, where the parent portal is on? */
async function guards(tx: Tx, institutionId: string, actorId: string, studentId: string): Promise<boolean> {
  if (!(await portalOn(tx, institutionId))) return false
  const found = await tx.execute(sql`select 1 from public.campusos_guardians_of(array[${studentId}]::text[]) where guardian_id = ${actorId}`)
  return found.rows.length > 0
}

/** One hand-in, for the class's staff, the student whose it is, or that student's guardian. */
export async function submissionView(actor: Actor, submissionId: string): Promise<SubmissionView> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { post, row } = await loadWork(tx, submissionId)
    const staff = await teachesTarget(tx, actor, post.target)
    if (!staff && row.student_id !== actor.id && !(await guards(tx, tenant, actor.id, row.student_id))) throw noPost()
    const [student] = (await tx.execute<{ name: string | null }>(sql`select name from users where id = ${row.student_id}`)).rows
    const view: SubmissionView = {
      ...workOf(row, post.timeZone),
      postId: post.id,
      studentId: row.student_id,
      studentName: student?.name ?? '',
      // A withdrawn post keeps the teacher's words from everybody but the teacher.
      title: post.withdrawnAt && !staff ? 'Withdrawn homework' : post.title,
      withdrawn: post.withdrawnAt !== null,
      earlier: (await attemptsOf(tx, post, row.student_id)).filter((w) => w.attempt < row.attempt),
    }
    if (!staff) return view
    // The oldest one not yet returned; from one that waits, the next one after it, so the walk ends.
    const [next] = (await tx.execute<{ id: string }>(sql`
      select s.id from learn_submissions s
        join users u on u.id = s.student_id and u.erased_at is null, learn_submissions here
       where here.id = ${row.id} and s.post_id = here.post_id and s.returned_at is null and s.id <> here.id
         and (here.returned_at is not null or (s.handed_in_at, s.id) > (here.handed_in_at, here.id))
       order by s.handed_in_at, s.id limit 1`)).rows
    return { ...view, leftClass: !(await inClass(tx, post, row.student_id)), erased: await erased(tx, row.student_id), ...(next ? { nextId: next.id } : {}) }
  })
}
