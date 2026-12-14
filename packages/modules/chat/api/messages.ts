import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { notify } from '@campusos/module-notices/api'
import {
  assertNotStudent, badThread, conversationArchived, currentRole, displayName, editWindowClosed, entitled, filesUnavailable, forbidden, isAdmin, isStaff, isVerifiedParentOf, messageEmpty, messageTooLong,
  meetingChatReadOnly, notAMember, notFound, relationEnded, teachesStudent, tenant, type Actor, type Tx,
} from './core'
import { editSchema, listMessagesSchema, messageIdSchema, readSchema, searchSchema, sendSchema } from './schemas'
import type { Role } from '@campusos/module-framework'
import { STAFF_AND_PARENTS } from '../route-roles'
import { attachFiles, checkFiles, readFiles } from './attachments'

const EDIT_HOURS = 24
const NOTIFY_MINUTES = 15

interface Conv { id: string; kind: string; archived: boolean; safeguarded: boolean; dmKey: string | null; studentId: string | null; memberRole: string | null; lastReadSeq: number }
async function loadConversation(tx: Tx, actor: Actor, id: string, role: Role): Promise<Conv> {
  const row = (await tx.execute(sql`select c.id, c.kind, c.archived_at is not null as archived, c.safeguarded, c.dm_key as "dmKey", c.student_id as "studentId", m.role as "memberRole", coalesce(m.last_read_seq, 0)::int as "lastReadSeq"
    from chat_conversations c left join chat_members m on (m.institution_id, m.conversation_id, m.user_id) = (c.institution_id, c.id, ${actor.id}) where c.id = ${id}`)).rows[0] as Conv | undefined
  if (!row || row.memberRole === null) throw notAMember()
  // A member whose role has since left staff (a parent, say) is out of every staff conversation (NEW-1004).
  if (['channel', 'private_channel', 'dm', 'group'].includes(row.kind) && !isStaff(role)) throw forbidden()
  return row
}

/** Every send into a guardian conversation re-checks both relations (1952, 954). */
async function recheckGuardian(tx: Tx, c: Conv, senderRole: Role) {
  const [parentId, staffId, studentId] = (c.dmKey ?? '').split('|')
  if (!parentId || !staffId || !studentId) throw relationEnded()
  if (!(await isVerifiedParentOf(tx, parentId, studentId))) throw relationEnded()
  if (isAdmin(senderRole)) return
  const staffRole = (await tx.execute(sql`select role from users where id = ${staffId} and erased_at is null`)).rows[0] as { role: Role } | undefined
  if (!staffRole || !(isAdmin(staffRole.role) || (await teachesStudent(tx, staffId, studentId)))) throw relationEnded()
}

function cleanBody(raw: string): string {
  const body = raw.trim()
  if (body.length === 0) throw messageEmpty()
  if (body.length > 4000) throw messageTooLong()
  return body
}

async function notifyRecipients(tx: Tx, actor: Actor, c: Conv) {
  if (c.kind !== 'guardian' && c.kind !== 'dm') return
  try {
    await tx.transaction(async (sp) => {
      const due = (await sp.execute(sql`update chat_members set notified_at = now()
        where conversation_id = ${c.id} and user_id <> ${actor.id} and (notified_at is null or notified_at < now() - make_interval(mins => ${NOTIFY_MINUTES}))
        returning user_id`)).rows as { user_id: string }[]
      if (due.length === 0) return
      const from = await displayName(sp as Tx, actor.id)
      await notify(sp as never, actor.institutionId!, { userIds: due.map((r) => r.user_id), moduleId: 'chat', title: `New message from ${from}`, body: 'Open Chat to read it.', link: `/chat?c=${c.id}` })
    })
  } catch { /* a notification failure never blocks the message */ }
}

export async function sendMessage(actor: Actor, input: unknown): Promise<{ id: string; seq: number; createdAt: string }> {
  const inst = tenant(actor)
  const d = sendSchema.parse(input)
  const body = cleanBody(d.body)
  // Count and total size first, then each file's type and bytes, all before the database is touched (decision 1961).
  if (d.files?.length) checkFiles(d.files)
  const files = d.files?.length ? readFiles(d.files) : []
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const c = await loadConversation(tx, actor, d.conversationId, role)
    if (c.archived) throw conversationArchived()
    if (c.kind === 'meeting') { if (!isStaff(role)) throw meetingChatReadOnly() } else assertNotStudent(role)
    if (c.kind === 'guardian') await recheckGuardian(tx, c, role)
    if (files.length) {
      if (!(await entitled(tx, inst, 'documents'))) throw filesUnavailable()
      // A student never attaches; a parent only in a conversation with a teacher of their child.
      if (role === 'student' || (role === 'parent' && c.kind !== 'guardian')) throw forbidden()
    }
    if (d.threadRootId) {
      const root = (await tx.execute(sql`select 1 from chat_messages where id = ${d.threadRootId} and conversation_id = ${c.id} and thread_root_id is null`)).rows
      if (root.length === 0) throw badThread()
    }
    const seq = ((await tx.execute(sql`update chat_conversations set last_seq = last_seq + 1 where id = ${c.id} returning last_seq::int as seq`)).rows[0] as { seq: number }).seq
    const msg = (await tx.execute(sql`insert into chat_messages (institution_id, conversation_id, seq, author_id, thread_root_id, body)
      values (${inst}, ${c.id}, ${seq}, ${actor.id}, ${d.threadRootId ?? null}, ${body})
      returning id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt"`)).rows[0] as { id: string; createdAt: string }
    if (files.length) await attachFiles(tx, inst, actor.id, msg.id, files)
    await tx.execute(sql`update chat_members set last_read_seq = ${seq} where conversation_id = ${c.id} and user_id = ${actor.id}`)
    await notifyRecipients(tx, actor, c)
    return { id: msg.id, seq, createdAt: msg.createdAt }
  })
}

export interface MessageRow {
  id: string; seq: number; authorId: string; authorName: string; body: string | null; deleted: boolean; edited: boolean
  threadRootId: string | null; createdAt: string; replyCount: number; lastReplyAt: string | null
  /** Files the message carries (the document id is the download key); none once the message is deleted. */
  attachments: { id: string; name: string }[]
}

export async function listMessages(actor: Actor, input: unknown): Promise<{ messages: MessageRow[]; lastReadSeq: number }> {
  const inst = tenant(actor)
  const d = listMessagesSchema.parse(input)
  const limit = d.limit ?? 50
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const c = await loadConversation(tx, actor, d.conversationId, role)
    if (c.kind === 'meeting' && c.archived && !isStaff(role)) throw conversationArchived()
    const iso = (col: string) => sql.raw(`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`)
    const scope = d.threadRootId ? sql`m.thread_root_id = ${d.threadRootId}` : sql`m.thread_root_id is null`
    const window = d.after !== undefined ? sql`m.seq > ${d.after}` : d.before !== undefined ? sql`m.seq < ${d.before}` : sql`true`
    const order = d.after !== undefined ? sql`asc` : sql`desc`
    const rows = (await tx.execute(sql`select * from (
      select m.id, m.seq::int as seq, m.author_id as "authorId", coalesce(nullif(btrim(u.name), ''), 'Someone') as "authorName",
             case when m.deleted_at is null then m.body end as body, m.deleted_at is not null as deleted, m.version > 1 as edited,
             m.thread_root_id as "threadRootId", ${iso('m.created_at')} as "createdAt",
             (select count(*)::int from chat_messages r where r.thread_root_id = m.id) as "replyCount",
             case when m.deleted_at is null then coalesce((select json_agg(json_build_object('id', a.document_id, 'name', a.name) order by a.name) from chat_attachments a where a.message_id = m.id), '[]'::json) else '[]'::json end as attachments,
             (select ${iso('max(r.created_at)')} from chat_messages r where r.thread_root_id = m.id) as "lastReplyAt"
        from chat_messages m join users u on u.id = m.author_id
       where m.conversation_id = ${c.id} and ${scope} and ${window} order by m.seq ${order} limit ${limit}) t order by seq asc`)).rows as unknown as MessageRow[]
    return { messages: rows, lastReadSeq: c.lastReadSeq }
  })
}

interface MessageCtx { id: string; authorId: string; createdOk: boolean; deleted: boolean; conversationId: string }
async function loadMessage(tx: Tx, id: string): Promise<MessageCtx> {
  const row = (await tx.execute(sql`select m.id, m.author_id as "authorId", m.created_at > now() - make_interval(hours => ${EDIT_HOURS}) as "createdOk", m.deleted_at is not null as deleted, m.conversation_id as "conversationId"
    from chat_messages m where m.id = ${id}`)).rows[0] as MessageCtx | undefined
  if (!row) throw notFound()
  return row
}

export async function editMessage(actor: Actor, input: unknown) {
  const inst = tenant(actor)
  const d = editSchema.parse(input)
  const body = cleanBody(d.body)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const m = await loadMessage(tx, d.messageId)
    const c = await loadConversation(tx, actor, m.conversationId, role)
    if (c.archived) throw conversationArchived()
    if (c.kind !== 'meeting') assertNotStudent(role)
    if (m.authorId !== actor.id) throw forbidden()
    if (m.deleted) throw notFound()
    if (!m.createdOk) throw editWindowClosed()
    if (c.kind === 'guardian') await recheckGuardian(tx, c, role)
    await tx.execute(sql`update chat_messages set body = ${body} where id = ${m.id}`)
    return { ok: true }
  })
}

export async function deleteMessage(actor: Actor, input: unknown) {
  const inst = tenant(actor)
  const d = messageIdSchema.parse(input)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const m = await loadMessage(tx, d.messageId)
    const c = await loadConversation(tx, actor, m.conversationId, role)
    if (c.kind !== 'meeting') assertNotStudent(role)
    const owner = c.memberRole === 'owner' && ['channel', 'private_channel', 'group'].includes(c.kind)
    if (m.authorId !== actor.id && !owner) throw forbidden()
    if (!m.deleted) await tx.execute(sql`update chat_messages set deleted_at = now(), deleted_by = ${actor.id} where id = ${m.id}`)
    return { ok: true }
  })
}

export async function markRead(actor: Actor, input: unknown) {
  const inst = tenant(actor)
  const d = readSchema.parse(input)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    await loadConversation(tx, actor, d.conversationId, role)
    await tx.execute(sql`update chat_members set last_read_seq = greatest(last_read_seq, least(${d.seq}::bigint, (select last_seq from chat_conversations where id = ${d.conversationId})))
      where conversation_id = ${d.conversationId} and user_id = ${actor.id}`)
    return { ok: true }
  })
}

/** Full text over the conversations the caller is in (1958). */
export async function searchMessages(actor: Actor, input: unknown) {
  const inst = tenant(actor, STAFF_AND_PARENTS)
  const d = searchSchema.parse(input)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    assertNotStudent(role)
    return (await tx.execute(sql`select m.conversation_id as "conversationId", m.id as "messageId", m.seq::int as seq, left(m.body, 160) as snippet,
        to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt"
      from chat_messages m join chat_members mm on (mm.institution_id, mm.conversation_id) = (m.institution_id, m.conversation_id) and mm.user_id = ${actor.id}
      join chat_conversations c on (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
     where m.deleted_at is null and to_tsvector('simple', m.body) @@ websearch_to_tsquery('simple', ${d.q})
       and (${isStaff(role)} or c.archived_at is null or c.kind <> 'meeting')
       and (${isStaff(role)} or c.kind in ('guardian', 'meeting'))
     order by m.created_at desc limit 50`)).rows as { conversationId: string; messageId: string; seq: number; snippet: string; createdAt: string }[]
  })
}
