import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { findStudentChoicesWithin, lookupQuery, lookupTimeout, rosterDateIST, sectionRosterOn } from '@campusos/module-academic/api'
import type { LookupResult } from '@campusos/module-framework'
import { notify } from '@campusos/module-notices/api'
import {
  assertNotStudent, badMembers, ChatError, conversationArchived, currentRole, displayName, forbidden, isAdmin, isStaff, isVerifiedParentOf, logChat, notAMember,
  notFound, notYourChildTeacher, notYourStudent, teachesStudent, tenant, STAFF, type Actor, type Tx,
} from './core'
import { browseSchema, contactsSchema, conversationIdSchema, createSchema, memberSchema, membersSchema, updateSchema } from './schemas'

const today = sql`${rosterDateIST(sql`now()`)}`
const pairKey = (a: string, b: string) => [a, b].sort().join('|')

export interface ConversationSummary {
  id: string; kind: string; name: string | null; topic: string | null; safeguarded: boolean; lastSeq: number; unread: number
  lastMessageAt: string | null; archived: boolean; myRole: 'owner' | 'member'; members: { id: string; name: string; role: string }[]
}

/** The caller's memberships, newest activity first. Archived meeting conversations are closed to non-staff (1953). */
export async function listConversations(actor: Actor): Promise<ConversationSummary[]> {
  const inst = tenant(actor)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const rows = (await tx.execute(sql`
      select c.id, c.kind, c.name, c.topic, c.safeguarded, c.last_seq::int as "lastSeq", greatest(c.last_seq - m.last_read_seq, 0)::int as unread,
             (select to_char(x.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from chat_messages x where x.conversation_id = c.id and x.seq = c.last_seq) as "lastMessageAt",
             c.archived_at is not null as archived, m.role as "myRole",
             coalesce((select json_agg(json_build_object('id', t.id, 'name', t.name, 'role', t.role) order by t.joined_at)
                         from (select u.id, coalesce(nullif(btrim(u.name), ''), 'Someone') as name, mm.role, mm.joined_at from chat_members mm join users u on u.id = mm.user_id
                                where mm.conversation_id = c.id order by mm.joined_at limit 6) t), '[]'::json) as members
        from chat_members m join chat_conversations c on (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
       where m.user_id = ${actor.id} and (${isStaff(role)} or c.archived_at is null or c.kind <> 'meeting')
         and (${isStaff(role)} or c.kind in ('guardian', 'meeting'))
       order by (select x.created_at from chat_messages x where x.conversation_id = c.id and x.seq = c.last_seq) desc nulls last, c.created_at desc
       limit 200`)).rows
    return rows as unknown as ConversationSummary[]
  })
}

async function activeStaff(tx: Tx, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return true
  const r = (await tx.execute(sql`select count(*)::int as n from users where id = any(${`{${ids.join(',')}}`}::text[]) and role::text = any(${`{${STAFF.join(",")}}`}::text[]) and erased_at is null`)).rows[0] as { n: number }
  return r.n === ids.length
}

async function pingNew(tx: Tx, actor: Actor, conversationId: string, recipients: string[]) {
  if (recipients.length === 0) return
  try {
    await tx.transaction(async (sp) => {
      const from = await displayName(sp as Tx, actor.id)
      await notify(sp as never, actor.institutionId!, { userIds: recipients, moduleId: 'chat', title: `New conversation from ${from}`, body: 'Open Chat to read it.', link: `/chat?c=${conversationId}` })
    })
  } catch { /* a notification failure never blocks the conversation */ }
}

async function insertConversation(tx: Tx, actor: Actor, v: { kind: string; name?: string | null; topic?: string | null; studentId?: string | null; dmKey?: string | null; safeguarded?: boolean }, memberIds: string[]) {
  const inst = actor.institutionId!
  const made = (await tx.execute(sql`insert into chat_conversations (institution_id, kind, name, topic, created_by, student_id, dm_key, safeguarded)
    values (${inst}, ${v.kind}, ${v.name ?? null}, ${v.topic ?? null}, ${actor.id}, ${v.studentId ?? null}, ${v.dmKey ?? null}, ${v.safeguarded ?? false})
    on conflict (institution_id, kind, dm_key) where dm_key is not null do nothing returning id`)).rows[0] as { id: string } | undefined
  if (!made) {
    const existing = (await tx.execute(sql`select id from chat_conversations where institution_id = ${inst} and kind = ${v.kind} and dm_key = ${v.dmKey ?? null}`)).rows[0] as { id: string }
    return { id: existing.id, created: false }
  }
  for (const userId of memberIds) {
    await tx.execute(sql`insert into chat_members (institution_id, conversation_id, user_id, role) values (${inst}, ${made.id}, ${userId}, ${userId === actor.id ? 'owner' : 'member'})`)
  }
  await logChat(tx, actor, 'chat.conversation-created', 'chat_conversations', made.id, { kind: v.kind })
  await pingNew(tx, actor, made.id, memberIds.filter((u) => u !== actor.id))
  return { id: made.id, created: true }
}

export async function createConversation(actor: Actor, input: unknown): Promise<{ id: string; created: boolean }> {
  const inst = tenant(actor)
  const d = createSchema.parse(input)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    assertNotStudent(role)
    if (d.kind === 'guardian') {
      if (role === 'parent') {
        if (!d.staffId) throw notYourChildTeacher()
        if (!(await isVerifiedParentOf(tx, actor.id, d.studentId)) || !(await teachesStudent(tx, d.staffId, d.studentId))) throw notYourChildTeacher()
        const staff = (await tx.execute(sql`select 1 from users where id = ${d.staffId} and role::text = any(${`{${STAFF.join(",")}}`}::text[]) and erased_at is null`)).rows
        if (staff.length === 0) throw notYourChildTeacher()
        return insertConversation(tx, actor, { kind: 'guardian', studentId: d.studentId, dmKey: `${actor.id}|${d.staffId}|${d.studentId}`, safeguarded: true }, [actor.id, d.staffId])
      }
      if (!isStaff(role)) throw forbidden()
      if (!(await teachesStudent(tx, actor.id, d.studentId)) && !isAdmin(role)) throw notYourStudent()
      if (!d.parentId || !(await isVerifiedParentOf(tx, d.parentId, d.studentId))) throw badMembers()
      return insertConversation(tx, actor, { kind: 'guardian', studentId: d.studentId, dmKey: `${d.parentId}|${actor.id}|${d.studentId}`, safeguarded: true }, [actor.id, d.parentId])
    }
    if (!isStaff(role)) throw forbidden()
    if (d.kind === 'channel' || d.kind === 'private_channel') return insertConversation(tx, actor, { kind: d.kind, name: d.name, topic: d.topic }, [actor.id])
    if (d.kind === 'dm') {
      if (d.userId === actor.id || !(await activeStaff(tx, [d.userId]))) throw badMembers()
      return insertConversation(tx, actor, { kind: 'dm', dmKey: pairKey(actor.id, d.userId) }, [actor.id, d.userId])
    }
    const others = [...new Set(d.userIds.filter((u) => u !== actor.id))]
    if (others.length < 2 || others.length > 19 || !(await activeStaff(tx, others))) throw badMembers()
    return insertConversation(tx, actor, { kind: 'group' }, [actor.id, ...others])
  })
}

interface Conv { id: string; kind: string; archived_at: string | null; role: string | null }
/** The conversation and the caller's own membership row; a missing conversation is a 404. */
async function load(tx: Tx, actor: Actor, id: string): Promise<Conv> {
  const row = (await tx.execute(sql`select c.id, c.kind, c.archived_at, m.role from chat_conversations c
    left join chat_members m on (m.institution_id, m.conversation_id, m.user_id) = (c.institution_id, c.id, ${actor.id}) where c.id = ${id}`)).rows[0] as Conv | undefined
  if (!row) throw notFound()
  return row
}
const requireOwner = (c: Conv) => {
  if (c.role === null) throw notAMember()
  if (c.role !== 'owner') throw forbidden()
}

export async function joinChannel(actor: Actor, input: unknown) {
  const inst = tenant(actor, STAFF)
  const d = conversationIdSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await currentRole(tx, actor)
    const c = await load(tx, actor, d.conversationId)
    if (c.kind !== 'channel') throw notFound()
    if (c.archived_at) throw conversationArchived()
    const added = (await tx.execute(sql`insert into chat_members (institution_id, conversation_id, user_id) values (${inst}, ${c.id}, ${actor.id}) on conflict do nothing returning user_id`)).rows
    if (added.length) await logChat(tx, actor, 'chat.member-added', 'chat_conversations', c.id, { userId: actor.id })
    return { ok: true }
  })
}

export async function leave(actor: Actor, input: unknown) {
  const inst = tenant(actor, STAFF)
  const d = conversationIdSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await currentRole(tx, actor)
    const c = await load(tx, actor, d.conversationId)
    if (c.role === null) throw notAMember()
    if (['guardian', 'dm', 'meeting'].includes(c.kind)) throw forbidden()
    await tx.execute(sql`delete from chat_members where conversation_id = ${c.id} and user_id = ${actor.id}`)
    await logChat(tx, actor, 'chat.member-removed', 'chat_conversations', c.id, { userId: actor.id, self: true })
    return { ok: true }
  })
}

export async function addMembers(actor: Actor, input: unknown) {
  const inst = tenant(actor, STAFF)
  const d = membersSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await currentRole(tx, actor)
    const c = await load(tx, actor, d.conversationId)
    requireOwner(c)
    if (!['private_channel', 'group'].includes(c.kind)) throw forbidden()
    if (c.archived_at) throw conversationArchived()
    const ids = [...new Set(d.userIds)]
    if (!(await activeStaff(tx, ids))) throw badMembers()
    if (c.kind === 'group') {
      await tx.execute(sql`select 1 from chat_conversations where id = ${c.id} for update`) // two owners cannot both pass the cap (NEW-1005)
      const have = (await tx.execute(sql`select count(*)::int as n from chat_members where conversation_id = ${c.id}`)).rows[0] as { n: number }
      if (have.n + ids.length > 20) throw badMembers()
    }
    const added: string[] = []
    for (const userId of ids) {
      const r = (await tx.execute(sql`insert into chat_members (institution_id, conversation_id, user_id) values (${inst}, ${c.id}, ${userId}) on conflict do nothing returning user_id`)).rows
      if (r.length) { added.push(userId); await logChat(tx, actor, 'chat.member-added', 'chat_conversations', c.id, { userId }) }
    }
    await pingNew(tx, actor, c.id, added)
    return { added: added.length }
  })
}

export async function removeMember(actor: Actor, input: unknown) {
  const inst = tenant(actor, STAFF)
  const d = memberSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await currentRole(tx, actor)
    const c = await load(tx, actor, d.conversationId)
    requireOwner(c)
    if (!['channel', 'private_channel', 'group'].includes(c.kind)) throw forbidden()
    const gone = (await tx.execute(sql`delete from chat_members where conversation_id = ${c.id} and user_id = ${d.userId} returning user_id`)).rows
    if (gone.length) await logChat(tx, actor, 'chat.member-removed', 'chat_conversations', c.id, { userId: d.userId })
    return { removed: gone.length }
  })
}

export async function updateConversation(actor: Actor, input: unknown) {
  const inst = tenant(actor, STAFF)
  const d = updateSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await currentRole(tx, actor)
    const c = await load(tx, actor, d.conversationId)
    requireOwner(c)
    if (!['channel', 'private_channel', 'group'].includes(c.kind)) throw forbidden()
    if (d.name !== undefined && !['channel', 'private_channel'].includes(c.kind)) throw forbidden()
    await tx.execute(sql`update chat_conversations set name = coalesce(${d.name ?? null}, name), topic = coalesce(${d.topic ?? null}, topic),
      archived_at = case when ${d.archived ?? null}::boolean is null then archived_at when ${d.archived ?? null}::boolean then coalesce(archived_at, now()) else null end where id = ${c.id}`)
    return { ok: true }
  })
}

/** Public channels, with whether the caller has joined. */
export async function browseChannels(actor: Actor, input: unknown = {}) {
  const inst = tenant(actor, STAFF)
  const d = browseSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await currentRole(tx, actor)
    const like = d.q ? `%${d.q.replace(/[\\%_]/g, '\\$&')}%` : '%'
    return (await tx.execute(sql`select c.id, c.name, c.topic, (select count(*)::int from chat_members m where m.conversation_id = c.id) as members,
        exists (select 1 from chat_members m where m.conversation_id = c.id and m.user_id = ${actor.id}) as joined
      from chat_conversations c where c.kind = 'channel' and c.archived_at is null and c.name ilike ${like} order by c.name limit 100`)).rows
  })
}

/**
 * Whom the caller may start a conversation with: a parent sees the teachers of
 * each verified child; staff who teach the student (or ADMIN) see that
 * student's verified parents; staff with no student get the staff directory.
 */
export async function contacts(actor: Actor, input: unknown = {}) {
  const inst = tenant(actor, [...STAFF, 'parent'])
  const d = contactsSchema.parse(input)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    if (role === 'parent') {
      const rows = (await tx.execute(sql`
        select x.student_id as "studentId", sn.name as "studentName", x.staff_id as "id", coalesce(nullif(btrim(un.name), ''), 'Teacher') as name, un.role, x.subject
          from (
            select l.student_id, s.class_teacher_id as staff_id, 'Class teacher' as subject
              from parent_links l join academic_section_members m on m.user_id = l.student_id join academic_sections s on s.id = m.section_id
             where l.parent_id = ${actor.id} and l.verified_at is not null and (public.campusos_age_status(l.student_id) <> 'adult' or l.adult_confirmed_at is not null)
               and s.class_teacher_id is not null and ${sectionRosterOn(sql`m.section_id`, today)}
            union all
            select l.student_id, o.faculty_user_id, c.title
              from parent_links l join academic_section_members m on m.user_id = l.student_id join academic_offerings o on o.section_id = m.section_id
              join academic_terms t on t.id = o.term_id join academic_courses c on c.id = o.course_id
             where l.parent_id = ${actor.id} and l.verified_at is not null and (public.campusos_age_status(l.student_id) <> 'adult' or l.adult_confirmed_at is not null)
               and o.faculty_user_id is not null and ${today} between t.starts_on and t.ends_on and ${sectionRosterOn(sql`m.section_id`, today)}
          ) x join users un on un.id = x.staff_id and un.erased_at is null join users sn on sn.id = x.student_id
         order by sn.name, un.name`)).rows as { studentId: string; studentName: string | null; id: string; name: string; role: string; subject: string }[]
      const byChild = new Map<string, { studentId: string; studentName: string | null; teachers: Map<string, { id: string; name: string; role: string; subjects: string[] }> }>()
      for (const r of rows) {
        const child = byChild.get(r.studentId) ?? { studentId: r.studentId, studentName: r.studentName, teachers: new Map() }
        const t = child.teachers.get(r.id) ?? { id: r.id, name: r.name, role: r.role, subjects: [] }
        if (!t.subjects.includes(r.subject)) t.subjects.push(r.subject)
        child.teachers.set(r.id, t); byChild.set(r.studentId, child)
      }
      return [...byChild.values()].map((c) => ({ studentId: c.studentId, studentName: c.studentName, teachers: [...c.teachers.values()] }))
    }
    if (!d.studentId) {
      // The staff directory for the direct and group tabs: names and roles of active staff, never students or parents.
      return (await tx.execute(sql`select u.id, coalesce(nullif(btrim(u.name), ''), 'Staff') as name, u.role from users u
        where u.institution_id = ${inst} and u.role::text = any(${`{${STAFF.join(",")}}`}::text[]) and u.erased_at is null and u.id <> ${actor.id}
          and (${d.q ?? null}::text is null or u.name ilike ${`%${(d.q ?? '').replace(/[\\%_]/g, '\\$&')}%`}) order by name limit 500`)).rows
    }
    if (!isAdmin(role) && !(await teachesStudent(tx, actor.id, d.studentId))) throw notYourStudent()
    return (await tx.execute(sql`select u.id, coalesce(nullif(btrim(u.name), ''), 'Parent') as name, l.relation from parent_links l join users u on u.id = l.parent_id
      where l.student_id = ${d.studentId} and l.verified_at is not null and u.erased_at is null and (public.campusos_age_status(l.student_id) <> 'adult' or l.adult_confirmed_at is not null) order by name`)).rows
  })
}

// --- for the meetings module (no route) ------------------------------------

/** A meeting's conversation: kind `meeting`, the title in `topic`. The caller (meetings) stores the returned id. */
export async function ensureMeetingConversation(tx: Tx, institutionId: string, meetingId: string, title: string, createdBy: string, safeguarded: boolean): Promise<string> {
  const row = (await tx.execute(sql`insert into chat_conversations (institution_id, kind, topic, created_by, safeguarded) values (${institutionId}, 'meeting', ${title.slice(0, 250)}, ${createdBy}, ${safeguarded}) returning id`)).rows[0] as { id: string }
  await addMeetingMember(tx, institutionId, row.id, createdBy, 'owner')
  await logChat(tx, { id: createdBy, institutionId } as Actor, 'chat.conversation-created', 'chat_conversations', row.id, { kind: 'meeting', meetingId })
  return row.id
}
export async function addMeetingMember(tx: Tx, institutionId: string, conversationId: string, userId: string, role: 'owner' | 'member' = 'member') {
  await tx.execute(sql`insert into chat_members (institution_id, conversation_id, user_id, role)
    select ${institutionId}, c.id, ${userId}, ${role} from chat_conversations c where c.id = ${conversationId} and c.institution_id = ${institutionId} and c.kind = 'meeting' on conflict do nothing`)
}
export async function setMeetingConversationSafeguarded(tx: Tx, conversationId: string) {
  await tx.execute(sql`update chat_conversations set safeguarded = true where id = ${conversationId} and kind = 'meeting'`)
}
export async function archiveMeetingConversation(tx: Tx, conversationId: string) {
  await tx.execute(sql`update chat_conversations set archived_at = coalesce(archived_at, now()) where id = ${conversationId} and kind = 'meeting'`)
}
export { ChatError }

/**
 * The student picker of the "Parent" tab: students matching the search whom the
 * caller teaches (ADMIN: any). Reuses Academic's reader, then keeps the hits the
 * caller may open a conversation about.
 */
export async function studentChoices(actor: Actor, req: Request): Promise<LookupResult> {
  const inst = tenant(actor, STAFF)
  const query = lookupQuery(req)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    await lookupTimeout(tx)
    if (isAdmin(role)) return { hits: (await findStudentChoicesWithin(tx, inst, query, false)).map((h) => ({ ...h, href: null })) }
    // The teaching relation is part of the query, so the cap of 12 counts only students the caller may open (NEW-997).
    const key = sql`lower(${query.q})`
    const rows = (await tx.execute(sql`
      with mine as (
        select m.user_id from academic_section_members m join academic_sections s on s.id = m.section_id
         where s.class_teacher_id = ${actor.id} and ${sectionRosterOn(sql`m.section_id`, today)}
        union
        select m.user_id from academic_section_members m join academic_offerings o on o.section_id = m.section_id join academic_terms t on t.id = o.term_id
         where o.faculty_user_id = ${actor.id} and ${sectionRosterOn(sql`m.section_id`, today)} and ${today} between t.starts_on and t.ends_on)
      select u.id, u.name, p.roll_no, p.registration_no
        from mine join users u on u.id = mine.user_id and u.institution_id = ${inst} and u.role = 'student' and u.erased_at is null
        left join academic_student_profiles p on p.student_id = u.id and p.institution_id = ${inst}
       where p.roll_key = ${key} or p.registration_key = ${key} or u.name_key = ${key}${query.like ? sql` or u.name_key like lower(${query.like}) escape '!'` : sql``}
       order by (p.roll_key = ${key} or p.registration_key = ${key}) desc, u.name_key, u.id limit 12`)).rows as { id: string; name: string | null; roll_no: string | null; registration_no: string | null }[]
    return { hits: rows.map((r) => ({ id: r.id, title: r.name?.trim() || 'Student', detail: r.roll_no ? `Roll ${r.roll_no}` : r.registration_no ? `Registration ${r.registration_no}` : null, href: null })) }
  })
}
