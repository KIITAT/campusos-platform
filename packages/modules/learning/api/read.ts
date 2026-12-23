import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { assertCanAccessStudent } from '@campusos/module-framework'
import { sectionRosterOn } from '@campusos/module-academic/api'
import { loadPost, noPost, notYourClass, parseTarget, teachesTarget, tenantOf, type Actor, type PostRow, type Tx } from './core'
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
  /** Staff who teach the class only. */
  linkUrl?: string | null
  roster?: Pupil[]
  /** The student's own tick, or the guardian's child's. */
  mine?: TickState | null
  /** The student `mine` belongs to. */
  studentId?: string
  /** A guardian with several children in the class who did not say which. */
  chooseChild?: true
}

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
        left join learn_ticks k on k.post_id = p.id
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

/** The course of a class post; a section's post is its diary. */
const subject = sql`coalesce((select c.code || ' ' || c.title from academic_offerings o join academic_courses c on c.id = o.course_id where o.id = s.offering_id), 'Class diary')`

/** The posts of one student: due from 14 days ago on, or a lesson day in the last 14 days; newest first, at most 60. */
export async function studentPosts(actor: Actor, studentId: string): Promise<PostItem[]> {
  return withTenant(tenantOf(actor), async (tx) => {
    await assertCanAccessStudent(tx, actor, studentId, 'academic_record')
    const found = await tx.execute<Row>(sql`
      select p.id, p.kind, ${subject} as subject, p.title, p.for_date::text as for_date, p.due_at, p.time_zone, k.state
        from learn_posts p
        join learn_spaces s on s.id = p.space_id
        left join academic_offerings o on o.id = s.offering_id
        join academic_section_members m on m.section_id = coalesce(s.section_id, o.section_id) and m.user_id = ${studentId}
        left join learn_ticks k on k.post_id = p.id and k.student_id = m.user_id
       where p.withdrawn_at is null
         and (p.due_at >= now() - interval '14 days' or p.for_date >= current_date - 14)
         and ${sectionRosterOn(sql`m.section_id`, sql`p.for_date`)}
       order by p.for_date desc, p.created_at desc, p.id
       limit 60`)
    return found.rows.map((r) => ({
      postId: r.id!,
      kind: r.kind as PostItem['kind'],
      subject: r.subject!,
      title: r.title!,
      forDate: r.for_date!,
      ...due(when(r.due_at ?? null), r.time_zone!),
      timeZone: r.time_zone!,
      state: (r.state ?? null) as TickState | null,
    }))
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

type Reader = { as: 'staff'; roster: Pupil[] } | { as: 'student'; pupil: Pupil } | { as: 'guardian'; children: Pupil[] }

/** Who is reading: staff of the class, a student of it on the lesson day, or such a student's guardian; else 404. */
async function reader(tx: Tx, actor: Actor, post: PostRow): Promise<Reader> {
  if (await teachesTarget(tx, actor, post.target)) return { as: 'staff', roster: await rosterOn(tx, post) }
  if (post.withdrawnAt) throw noPost()
  const roster = await rosterOn(tx, post)
  const self = roster.find((p) => p.studentId === actor.id)
  if (self) return { as: 'student', pupil: self }
  // The parents module owns the function; without its migrations nobody is a guardian.
  const [known] = (await tx.execute<{ ok: boolean }>(sql`select to_regprocedure('public.campusos_guardians_of(text[])') is not null as ok`)).rows
  if (known?.ok && roster.length > 0) {
    const ids = sql.join(roster.map((p) => sql`${p.studentId}`), sql`, `)
    const mine = await tx.execute<{ student_id: string }>(sql`select student_id from public.campusos_guardians_of(array[${ids}]::text[]) where guardian_id = ${actor.id}`)
    const children = roster.filter((p) => mine.rows.some((r) => r.student_id === p.studentId))
    if (children.length > 0) return { as: 'guardian', children }
  }
  throw noPost()
}

/** One post for whoever may see it; `roster` only for staff who teach it, `mine` only for the student or guardian. */
export async function postView(actor: Actor, postId: string, studentId?: string): Promise<PostView> {
  return withTenant(tenantOf(actor), async (tx) => {
    const post = await loadPost(tx, postId)
    const as = await reader(tx, actor, post)
    const found = await tx.execute<{ subject: string }>(sql`select ${subject} as subject from learn_posts p join learn_spaces s on s.id = p.space_id where p.id = ${post.id}`)
    const view: PostView = {
      postId: post.id,
      kind: post.kind,
      subject: found.rows[0]!.subject,
      title: post.title,
      body: post.body,
      forDate: post.forDate,
      ...due(post.dueAt, post.timeZone),
      timeZone: post.timeZone,
      revision: post.revision,
      withdrawn: post.withdrawnAt !== null,
      linkHost: post.linkUrl ? new URL(post.linkUrl).host : null,
    }
    if (as.as === 'staff') return { ...view, linkUrl: post.linkUrl, roster: as.roster }
    if (as.as === 'student') return { ...view, mine: as.pupil.state, studentId: as.pupil.studentId }
    const child = studentId ? as.children.find((c) => c.studentId === studentId) : as.children.length === 1 ? as.children[0] : undefined
    if (child) return { ...view, mine: child.state, studentId: child.studentId }
    if (studentId) throw noPost()
    return { ...view, chooseChild: true }
  })
}

/** 303 to the stored link after the same check as the view. The server never fetches the address. */
export async function openLink(actor: Actor, postId: string): Promise<Response> {
  return withTenant(tenantOf(actor), async (tx) => {
    const post = await loadPost(tx, postId)
    await reader(tx, actor, post)
    if (!post.linkUrl) throw noPost()
    return new Response(null, { status: 303, headers: { location: post.linkUrl, 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' } })
  })
}
