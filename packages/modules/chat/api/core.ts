import { sql } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import { ADMIN, MEMBERS, STAFF, hasRole, type PluginActor, type Role } from '@campusos/module-framework'
import { rosterDateIST, sectionRosterOn } from '@campusos/module-academic/api'

export type Actor = PluginActor
export type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]
export { ADMIN, MEMBERS, STAFF }

/** `status` and `code` are what the host turns into the response. */
export class ChatError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 429 | 503, readonly code: string, message: string) { super(message) }
}
// Decision 1989: these strings are fixed.
export const notForStudents = () => new ChatError(403, 'chat_not_for_students', 'Chat is not available to students.')
export const meetingChatReadOnly = () => new ChatError(403, 'meeting_chat_read_only', 'Only staff can write in meeting chat. Raise your hand instead.')
export const notAMember = () => new ChatError(403, 'not_a_member', 'You are not in this conversation.')
export const relationEnded = () => new ChatError(403, 'relation_ended', 'You can no longer message about this student.')
export const notYourChildTeacher = () => new ChatError(403, 'not_your_child_teacher', "Choose one of your child's teachers.")
export const notYourStudent = () => new ChatError(403, 'not_your_student', 'You do not teach this student.')
export const messageEmpty = () => new ChatError(400, 'message_empty', 'Write a message first.')
export const messageTooLong = () => new ChatError(400, 'message_too_long', 'A message can have at most 4000 characters.')
export const editWindowClosed = () => new ChatError(409, 'edit_window_closed', 'A message can be edited for 24 hours.')
export const conversationArchived = () => new ChatError(409, 'conversation_archived', 'This conversation is closed.')
export const badMembers = () => new ChatError(400, 'bad_members', 'A group has 3 to 20 staff members.')
export const forbidden = () => new ChatError(403, 'forbidden', 'Your role cannot perform this operation.')
export const notFound = () => new ChatError(404, 'not_found', 'Not found.')
export const tooManyFiles = () => new ChatError(400, 'too_many_files', 'Attach at most 4 files.')
export const filesTooLarge = () => new ChatError(400, 'files_too_large', 'Files in one message can be at most 11 MB together.')
export const filesUnavailable = () => new ChatError(409, 'files_unavailable', 'Files are not available in chat on this server.')
export const badThread = () => new ChatError(400, 'bad_thread', 'Reply to a message in this conversation.')

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (id: string) => UUID.test(id)

/** The role gate every operation starts with; the record checks come after it. */
export function tenant(actor: Actor, roles: readonly Role[] = MEMBERS): string {
  if (!actor.institutionId) throw new ChatError(400, 'no_institution', 'An institution is required.')
  if (!hasRole(actor.role, roles)) throw forbidden()
  return actor.institutionId
}

/** The caller's role as the database has it now (a session can carry an old one); erased or pending accounts are refused. */
export async function currentRole(tx: Tx, actor: Actor): Promise<Role> {
  const row = (await tx.execute(sql`select role from users where id = ${actor.id} and institution_id = ${actor.institutionId} and erased_at is null`)).rows[0] as { role: Role } | undefined
  if (!row || row.role === 'pending') throw forbidden()
  return row.role
}

export const isStaff = (role: Role) => hasRole(role, STAFF)
export const isAdmin = (role: Role) => hasRole(role, ADMIN)

/** Students never use chat (decision 1953); meeting conversations are the one exception and have their own routes. */
export function assertNotStudent(role: Role) {
  if (role === 'student') throw notForStudents()
}

const today = sql`${rosterDateIST(sql`now()`)}`

/**
 * Is this staff member a teacher of the student today: the section's class
 * teacher, or the faculty of an offering of the section in a term whose dates
 * contain today. A finalised (promoted) section no longer counts (NEW-949).
 */
export async function teachesStudent(tx: Tx, staffId: string, studentId: string): Promise<boolean> {
  const r = (await tx.execute(sql`select exists (
    select 1 from academic_section_members m join academic_sections s on s.id = m.section_id
     where m.user_id = ${studentId} and s.class_teacher_id = ${staffId} and ${sectionRosterOn(sql`m.section_id`, today)}
    union all
    select 1 from academic_section_members m join academic_offerings o on o.section_id = m.section_id
      join academic_terms t on t.id = o.term_id
     where m.user_id = ${studentId} and o.faculty_user_id = ${staffId} and ${sectionRosterOn(sql`m.section_id`, today)}
       and ${today} between t.starts_on and t.ends_on) as ok`)).rows[0] as { ok: boolean }
  return r.ok
}

/** The parents module's `childrenOf` predicate in SQL: a verified link, and for an adult student their confirmation. */
export async function isVerifiedParentOf(tx: Tx, parentId: string, studentId: string): Promise<boolean> {
  const has = (await tx.execute(sql`select to_regclass('public.parent_links') is not null as ok`)).rows[0] as { ok: boolean }
  if (!has.ok) return false
  const r = (await tx.execute(sql`select exists (select 1 from parent_links l
    where l.parent_id = ${parentId} and l.student_id = ${studentId} and l.verified_at is not null
      and (public.campusos_age_status(l.student_id) <> 'adult' or l.adult_confirmed_at is not null)) as ok`)).rows[0] as { ok: boolean }
  return r.ok
}

/** Ids and fixed words only: never message text or a name. */
export const logChat = (tx: Tx, actor: Actor, action: string, entity: string, entityId: string, detail?: Record<string, unknown>) =>
  audit(tx, { institutionId: actor.institutionId!, actorId: actor.id, actorEmail: null, moduleId: 'chat', action, entity, entityId, reason: action, detail })

export async function displayName(tx: Tx, userId: string): Promise<string> {
  const r = (await tx.execute(sql`select coalesce(nullif(btrim(name), ''), 'Someone') as n from users where id = ${userId}`)).rows[0] as { n: string } | undefined
  return r?.n ?? 'Someone'
}

/** Documents is on for the institution and its chat support (documents 0001) is applied: a hub may run chat 0.2.0 beside documents 0.1.0 (NEW-1015). */
export async function filesAvailable(tx: Tx, institutionId: string): Promise<boolean> {
  if (!(await entitled(tx, institutionId, 'documents'))) return false
  const r = (await tx.execute(sql`select 1 from pg_constraint where conrelid = to_regclass('public.documents_files') and conname = 'documents_files_scope'
    and pg_get_constraintdef(oid) like '%''chat''%'`)).rows
  return r.length > 0
}

/** Whether the institution has an entitlement on, read on the caller's own transaction. */
export async function entitled(tx: Tx, institutionId: string, moduleId: string): Promise<boolean> {
  const rows = (await tx.execute(sql`select enabled from institution_modules where institution_id = ${institutionId} and module_id = ${moduleId}`)).rows as { enabled: boolean }[]
  return rows[0]?.enabled === true
}
