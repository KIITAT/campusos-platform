import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { assertCanAccessStudent } from '@campusos/module-framework'
import { sectionRosterOn } from '@campusos/module-academic/api'
import { portalOn } from './alerts'
import { attemptsOf, extensionOf, latestWork, stateWords, type Work } from './submissions'
import { loadPost, noPost, notYourClass, parseTarget, teachesTarget, tenantOf, withdrawn, type Actor, type PostRow, type Tx } from './core'
import { wallClock } from './time'

export type TickState = 'done' | 'not_done' | 'excused'

export interface PostItem {
  postId: string
  kind: 'homework' | 'diary'
  subject: string
  title: string
  forDate: string
  dueAt: string | null
  dueText: string
  timeZone: string
  state: TickState | null
  /** What to say instead of the tick: the state of a hand-in, what is to be handed in, or why nothing was asked. */
  status?: string
}

export interface StaffPost extends Omit<PostItem, 'state' | 'subject'> {
  revision: number
  withdrawn: boolean
  done: number
  notDone: number
  excused: number
}

export interface Pupil {
  studentId: string
  studentName: string
  state: TickState | null
}

export interface WorkRow {
  studentId: string
  studentName: string
  submissionId: string | null
  state: string
  handedText: string
  late: boolean
  leftClass: boolean
  /** Returned for good: nothing more can be handed in. */
  closed: boolean
}

export interface PostView {
  postId: string
  kind: 'homework' | 'diary'
  subject: string
  title: string
  body: string
  forDate: string
  dueAt: string | null
  dueText: string
  timeZone: string
  revision: number
  withdrawn: boolean
  /** The host of the stored link, for "Open <host>"; null when there is none. */
  linkHost: string | null
  /** The teacher's file, when there is one this reader may open. */
  file: { fileId: string; name: string; size: number } | null
  /** Staff who teach the class only. */
  linkUrl?: string | null
  roster?: Pupil[]
  /** The student's own tick, or the guardian's child's. */
  mine?: TickState | null
  /** The student `mine` belongs to. */
  studentId?: string
  accepts: PostRow['accepts']
  cutoffAt?: string | null
  /** Staff, where work is handed in: the class and everybody who handed something in. */
  works?: WorkRow[]
  /** The student's newest hand-in, or the guardian's child's. */
  work?: Work
  /** The attempts before `work`, the newest first. */
  earlier?: Work[]
  status?: string
  /** May the student who is reading write now? */
  canHandIn?: boolean
  /** A guardian with several children in the class who did not say which. */
  chooseChild?: true
}

export const WORDS: Record<TickState, string> = { done: 'Done', not_done: 'Not done', excused: 'Excused' }
export const tickWord = (state: TickState | null) => (state ? WORDS[state] : 'Not checked yet')
/** A row of a pupil's list, on the pupil's page and on the guardian's: the tick in words, and a diary with its day. */
export const listRow = (p: PostItem) => ({ ...p, state: p.kind === 'homework' ? (p.status ?? tickWord(p.state)) : '', due: p.dueText || `Diary, ${p.forDate}` })

const due = (at: Date | null, timeZone: string) => ({
  dueAt: at?.toISOString() ?? null,
  dueText: at ? `${wallClock(at, timeZone)} ${timeZone}` : '',
})
const when = (value: string | null) => (value === null ? null : new Date(value))

type Row = Record<string, string | null> & { revision?: number }

/** Staff: the newest 100 posts of one class, withdrawn ones included, with counts of each tick. */
export async function classPosts(actor: Actor, target: string): Promise<StaffPost[]> {
  const t = parseTarget(target)
  return withTenant(tenantOf(actor), async (tx) => {
    if (!(await teachesTarget(tx, actor, t))) throw notYourClass()
    const found = await tx.execute<Record<string, string | number | null>>(sql`
      select p.id, p.kind, p.title, p.for_date::text as for_date, p.due_at, p.time_zone, p.revision, p.withdrawn_at,
             count(k.*) filter (where k.state = 'done')::int as done,
             count(k.*) filter (where k.state = 'not_done')::int as not_done,
             count(k.*) filter (where k.state = 'excused')::int as excused
        from learn_posts p
        join learn_spaces s on s.id = p.space_id
        left join academic_offerings o on o.id = s.offering_id
        -- only the pupils who are still in the class are counted
        left join learn_ticks k on k.post_id = p.id and exists (
          select 1 from academic_section_members m join users u on u.id = m.user_id and u.role = 'student' and u.erased_at is null
           where m.user_id = k.student_id and m.section_id = coalesce(s.section_id, o.section_id) and ${sectionRosterOn(sql`m.section_id`, sql`p.for_date`)})
       where ${t.kind === 'class' ? sql`s.offering_id = ${t.offeringId}` : sql`s.section_id = ${t.sectionId}`}
       group by p.id
       order by p.for_date desc, p.created_at desc, p.id
       limit 100`)
    return found.rows.map((r) => ({
      postId: r.id as string,
      kind: r.kind as StaffPost['kind'],
      title: r.title as string,
      forDate: r.for_date as string,
      ...due(when(r.due_at as string | null), r.time_zone as string),
      timeZone: r.time_zone as string,
      revision: r.revision as number,
      withdrawn: r.withdrawn_at !== null,
      done: r.done as number,
      notDone: r.not_done as number,
      excused: r.excused as number,
    }))
  })
}

/** The course of a class post; a section's post belongs to the class as a whole. */
const subject = sql`coalesce((select c.code || ' ' || c.title from academic_offerings o join academic_courses c on c.id = o.course_id where o.id = s.offering_id),
  case p.kind when 'homework' then 'Class homework' else 'Class diary' end)`

const SHOWN = 60

const SET_BEFORE = 'Set before you were added to this class'

/**
 * What a student is told of one homework where the tick does not say it. The membership day is when the row was
 * written, so it only chooses words; nothing here says late or missing from the class list.
 */
function statusOf(p: { kind: string; accepts: string; work?: { state: string } | null; tick: string | null; joinedAfter: boolean; open: boolean }): string | undefined {
  if (p.kind !== 'homework') return undefined
  if (p.work) return p.work.state
  if (p.tick) return undefined
  if (p.joinedAfter) return SET_BEFORE
  return p.accepts !== 'none' && p.open ? 'To hand in' : undefined
}

/**
 * The posts of one student: due from 14 days ago on, or a lesson day in the last 14 days. Homework still due comes
 * first, soonest first, then the rest, newest lesson first; `more` when rows are left out after the first 60.
 * Reading follows a hand-in: what was handed in stays listed after a change of class or a withdrawal.
 */
export async function studentPosts(actor: Actor, studentId: string): Promise<{ items: PostItem[]; more: boolean }> {
  return withTenant(tenantOf(actor), async (tx) => {
    await assertCanAccessStudent(tx, actor, studentId, 'academic_record')
    const due_ = sql`greatest(p.due_at, e.due_at)`
    const found = await tx.execute<Row & { late: boolean | null; again: boolean | null; returned: boolean; handed: boolean; joined_after: boolean; open: boolean }>(sql`
      select p.id, p.kind, ${subject} as subject, p.title, p.for_date::text as for_date, ${due_} as due_at, p.time_zone, k.state,
             p.accepts, p.withdrawn_at, h.attempt is not null as handed, h.late, h.again, h.returned_at is not null as returned,
             coalesce(m.created_at > p.created_at, false) as joined_after,
             p.cutoff_at is null or date_trunc('minute', now()) <= greatest(p.cutoff_at, e.due_at) as open
        from learn_posts p
        join learn_spaces s on s.id = p.space_id
        left join academic_offerings o on o.id = s.offering_id
        left join academic_section_members m on m.section_id = coalesce(s.section_id, o.section_id) and m.user_id = ${studentId}
          and ${sectionRosterOn(sql`m.section_id`, sql`p.for_date`)}
        left join learn_ticks k on k.post_id = p.id and k.student_id = ${studentId}
        left join learn_extensions e on e.post_id = p.id and e.student_id = ${studentId}
        left join lateral (select w.attempt, w.late, w.again, w.returned_at from learn_submissions w
                            where w.post_id = p.id and w.student_id = ${studentId} order by w.attempt desc limit 1) h on true
       -- Only posts of the student's own sections, and those they handed in, are looked at (NEW-2652); the lines below decide.
       where p.id in (
               select mp.id from academic_section_members mm
                 join learn_spaces ms on ms.section_id = mm.section_id
                 join learn_posts mp on mp.space_id = ms.id
                where mm.user_id = ${studentId}
               union all
               select mp.id from academic_section_members mm
                 join academic_offerings mo on mo.section_id = mm.section_id
                 join learn_spaces ms on ms.offering_id = mo.id and ms.section_id is null
                 join learn_posts mp on mp.space_id = ms.id
                where mm.user_id = ${studentId}
               union all
               select w.post_id from learn_submissions w where w.student_id = ${studentId})
         and (m.user_id is not null or h.attempt is not null)
         and (p.withdrawn_at is null or h.attempt is not null)
         and (${due_} >= now() - interval '14 days' or p.for_date >= current_date - 14 or h.returned_at >= now() - interval '14 days' -- locale-ok: P2-30 cut b, the server day only bounds a 14-day list window
           -- work that waits to be returned stays, however old
           or (h.attempt is not null and h.returned_at is null and p.withdrawn_at is null))
       order by coalesce(${due_} >= now(), false) desc, case when ${due_} >= now() then ${due_} end, p.for_date desc, p.created_at desc, p.id
       limit ${SHOWN + 1}`)
    const items = found.rows.slice(0, SHOWN).map((r) => {
      const state = (r.state ?? null) as TickState | null
      const work = r.handed ? { state: stateWords({ returned: r.returned, again: r.again!, late: r.late! }) } : null
      const status = statusOf({ kind: r.kind!, accepts: r.accepts!, work, tick: state, joinedAfter: r.joined_after, open: r.open })
      return {
        postId: r.id!,
        kind: r.kind as PostItem['kind'],
        subject: r.subject!,
        title: r.withdrawn_at ? 'Withdrawn homework' : r.title!,
        forDate: r.for_date!,
        ...due(when(r.due_at ?? null), r.time_zone!),
        timeZone: r.time_zone!,
        state,
        ...(status ? { status } : {}),
      }
    })
    return { items, more: found.rows.length > SHOWN }
  })
}

/** Students of the post's class on its lesson day. */
export async function rosterOn(tx: Tx, post: PostRow): Promise<Pupil[]> {
  const found = await tx.execute<Row>(sql`
    select u.id, u.name, k.state from academic_section_members m
      join users u on u.id = m.user_id and u.role = 'student' and u.erased_at is null
      left join learn_ticks k on k.post_id = ${post.id} and k.student_id = u.id
     where m.section_id = ${post.sectionId} and ${sectionRosterOn(sql`m.section_id`, sql`${post.forDate}::date`)}
     order by u.name, u.id`)
  return found.rows.map((r) => ({ studentId: r.id!, studentName: r.name ?? '', state: (r.state ?? null) as TickState | null }))
}

/** A pupil as one reader sees them: in the class today or not. */
type Child = Pupil & { member: boolean }
type Reader = { as: 'staff'; roster: Pupil[] } | { as: 'student'; pupil: Child } | { as: 'guardian'; children: Child[] }

/** Whoever handed something in, also after leaving the class. */
async function handedIn(tx: Tx, post: PostRow): Promise<Pupil[]> {
  const found = await tx.execute<Row>(sql`
    select distinct u.id, u.name, k.state from learn_submissions w
      join users u on u.id = w.student_id and u.role = 'student' and u.erased_at is null
      left join learn_ticks k on k.post_id = w.post_id and k.student_id = u.id
     where w.post_id = ${post.id}`)
  return found.rows.map((r) => ({ studentId: r.id!, studentName: r.name ?? '', state: (r.state ?? null) as TickState | null }))
}

/** The class on the lesson day, then those who left it with work handed in. */
function together(roster: Pupil[], handed: Pupil[]): Child[] {
  const inside = new Set(roster.map((p) => p.studentId))
  return [...roster.map((p) => ({ ...p, member: true })), ...handed.filter((p) => !inside.has(p.studentId)).map((p) => ({ ...p, member: false }))]
}

/**
 * Who is reading: staff of the class, a student of it on the lesson day or one who handed something in, or such a
 * student's guardian; else 404. The last two are told when the post was withdrawn, unless they have work of their
 * own there, which they keep.
 */
export async function reader(tx: Tx, actor: Actor, post: PostRow, studentId?: string): Promise<Reader> {
  if (await teachesTarget(tx, actor, post.target)) return { as: 'staff', roster: await rosterOn(tx, post) }
  const handed = await handedIn(tx, post)
  const has = new Set(handed.map((p) => p.studentId))
  const people = together(await rosterOn(tx, post), handed)
  const self = people.find((p) => p.studentId === actor.id)
  if (self) {
    if (post.withdrawnAt && !has.has(actor.id)) throw withdrawn()
    return { as: 'student', pupil: self }
  }
  if (people.length > 0 && (await portalOn(tx, tenantOf(actor)))) {
    const ids = sql.join(people.map((p) => sql`${p.studentId}`), sql`, `)
    const mine = await tx.execute<{ student_id: string }>(sql`select student_id from public.campusos_guardians_of(array[${ids}]::text[]) where guardian_id = ${actor.id}`)
    let children = people.filter((p) => mine.rows.some((r) => r.student_id === p.studentId))
    if (children.length > 0 && (!studentId || children.some((c) => c.studentId === studentId))) {
      if (post.withdrawnAt) {
        children = children.filter((c) => has.has(c.studentId))
        if (children.length === 0 || (studentId && !has.has(studentId))) throw withdrawn()
      }
      return { as: 'guardian', children }
    }
  }
  throw noPost()
}

/** The view of one student's own place in a post. */
async function ownPart(tx: Tx, post: PostRow, child: Child, mayWrite: boolean): Promise<Partial<PostView>> {
  // Only this pupil's rows are read: nobody else's text leaves the database for this page.
  const [work, ...earlier] = post.accepts === 'none' ? [] : await attemptsOf(tx, post, child.studentId)
  const [at] = (await tx.execute<{ joined_after: boolean }>(sql`select m.created_at > p.created_at as joined_after from learn_posts p
    join academic_section_members m on m.section_id = ${post.sectionId} and m.user_id = ${child.studentId} where p.id = ${post.id}`)).rows
  const own = await extensionOf(tx, post.id, child.studentId)
  // To the end of its minute, as the database counts it.
  const open = !post.cutoffAt || Math.floor(Date.now() / 60_000) * 60_000 <= Math.max(post.cutoffAt.getTime(), own?.getTime() ?? 0)
  const status = statusOf({ kind: post.kind, accepts: post.accepts, work, tick: child.state, joinedAfter: at?.joined_after ?? false, open })
  return {
    mine: child.state,
    studentId: child.studentId,
    ...(work ? { work, earlier } : {}),
    ...(status ? { status } : {}),
    canHandIn: mayWrite && child.member && !post.withdrawnAt && post.accepts !== 'none' && open && (!work || !work.returned || work.again),
    ...(own && post.dueAt && own > post.dueAt ? due(own, post.timeZone) : {}),
  }
}

/** One post for whoever may see it; `roster` only for staff who teach it, `mine` only for the student or guardian. */
export async function postView(actor: Actor, postId: string, studentId?: string): Promise<PostView> {
  return withTenant(tenantOf(actor), async (tx) => {
    const post = await loadPost(tx, postId)
    const as = await reader(tx, actor, post, studentId)
    const found = await tx.execute<{ subject: string }>(sql`select ${subject} as subject from learn_posts p join learn_spaces s on s.id = p.space_id where p.id = ${post.id}`)
    // A withdrawn post keeps the teacher's words from everybody but the teacher.
    const hidden = post.withdrawnAt !== null && as.as !== 'staff'
    const view: PostView = {
      postId: post.id,
      kind: post.kind,
      subject: found.rows[0]!.subject,
      title: hidden ? 'Withdrawn homework' : post.title,
      body: hidden ? '' : post.body,
      forDate: post.forDate,
      ...due(hidden ? null : post.dueAt, post.timeZone),
      timeZone: post.timeZone,
      revision: post.revision,
      withdrawn: post.withdrawnAt !== null,
      linkHost: post.linkUrl && !hidden ? new URL(post.linkUrl).host : null,
      file: hidden ? null : ((await tx.execute<NonNullable<PostView['file']> & Record<string, unknown>>(sql`select id as "fileId", name, size_bytes as size from learn_files
        where post_id = ${post.id} and removed_at is null and freed_at is null`)).rows[0] ?? null),
      accepts: post.accepts,
    }
    if (as.as === 'staff') {
      const works = post.accepts === 'none' ? new Map<string, Work>() : await latestWork(tx, post)
      return {
        ...view,
        linkUrl: post.linkUrl,
        cutoffAt: post.cutoffAt?.toISOString() ?? null,
        roster: as.roster,
        ...(post.accepts === 'none'
          ? {}
          : {
              works: together(as.roster, await handedIn(tx, post)).map((p) => {
                const work = works.get(p.studentId)
                return {
                  studentId: p.studentId,
                  studentName: p.studentName,
                  submissionId: work?.submissionId ?? null,
                  state: work?.state ?? 'Not handed in',
                  handedText: work?.handedText ?? '',
                  late: work?.late ?? false,
                  leftClass: !p.member,
                  closed: Boolean(work?.returned && !work.again),
                }
              }),
            }),
      }
    }
    if (as.as === 'student') return { ...view, ...(await ownPart(tx, post, as.pupil, true)) }
    const child = studentId ? as.children.find((c) => c.studentId === studentId) : as.children.length === 1 ? as.children[0] : undefined
    if (child) return { ...view, ...(await ownPart(tx, post, child, false)) }
    return { ...view, chooseChild: true }
  })
}

/** 303 to the stored link after the same check as the view. The server never fetches the address. */
export async function openLink(actor: Actor, postId: string): Promise<Response> {
  return withTenant(tenantOf(actor), async (tx) => {
    const post = await loadPost(tx, postId)
    const as = await reader(tx, actor, post)
    if (post.withdrawnAt && as.as !== 'staff') throw withdrawn()
    if (!post.linkUrl) throw noPost()
    return new Response(null, { status: 303, headers: { location: post.linkUrl, 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' } })
  })
}
