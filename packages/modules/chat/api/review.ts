import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { logSensitiveRead } from '@campusos/db/sensitive-reads'
import { csvCell } from '@campusos/module-framework'
import { ADMIN, currentRole, forbidden, isAdmin, logChat, notFound, tenant, type Actor, type Tx } from './core'
import { exportSchema, reviewListSchema, reviewMessagesSchema, settingsSchema } from './schemas'

const iso = (col: string) => sql.raw(`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`)

/** The caller is an administrator now, by the database's word and not the session's. */
async function requireAdmin(tx: Tx, actor: Actor) {
  if (!isAdmin(await currentRole(tx, actor))) throw forbidden()
}

export async function getSettings(actor: Actor): Promise<{ retentionDays: number; updatedAt: string | null }> {
  const inst = tenant(actor, ADMIN)
  return withTenant(inst, async (tx) => {
    await requireAdmin(tx, actor)
    const row = (await tx.execute(sql`select retention_days::int as "retentionDays", ${iso('updated_at')} as "updatedAt" from chat_settings where institution_id = ${inst}`)).rows[0] as { retentionDays: number; updatedAt: string } | undefined
    return row ?? { retentionDays: 365, updatedAt: null }
  })
}

/** Decision 1956: 30 to 3650 days, ADMIN only, audited with the old and new value. A parent or student conversation keeps 365 whatever this says. */
export async function setSettings(actor: Actor, input: unknown): Promise<{ retentionDays: number; notice: string }> {
  const inst = tenant(actor, ADMIN)
  const d = settingsSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await requireAdmin(tx, actor)
    const before = (await tx.execute(sql`select retention_days::int as n from chat_settings where institution_id = ${inst} for update`)).rows[0] as { n: number } | undefined
    const from = before?.n ?? 365
    await tx.execute(sql`insert into chat_settings (institution_id, retention_days, updated_at, updated_by) values (${inst}, ${d.retentionDays}, now(), ${actor.id})
      on conflict (institution_id) do update set retention_days = excluded.retention_days, updated_at = now(), updated_by = excluded.updated_by`)
    if (from !== d.retentionDays) await logChat(tx, actor, 'chat.settings-changed', 'chat_settings', inst, { from, to: d.retentionDays })
    return { retentionDays: d.retentionDays, notice: 'Chat retention saved.' }
  })
}

interface Reviewable { id: string; kind: string; studentId: string | null; createdBy: string }
/** A safeguarded conversation, or 404: a staff-only conversation is never reviewable (decision 1955). */
async function loadSafeguarded(tx: Tx, id: string): Promise<Reviewable> {
  const row = (await tx.execute(sql`select id, kind, student_id as "studentId", created_by as "createdBy" from chat_conversations where id = ${id} and safeguarded`)).rows[0] as Reviewable | undefined
  if (!row) throw notFound()
  return row
}

/**
 * One sensitive-read row and one `chat.reviewed` audit row when this administrator opens a conversation, and not again
 * for 24 hours (decision 1955). Reading it in pages, exporting it or downloading its files all come through here.
 */
export async function logReview(tx: Tx, actor: Actor, c: Reviewable) {
  const seen = (await tx.execute(sql`select 1 from audit_log where actor_id = ${actor.id} and module_id = 'chat' and action = 'chat.reviewed'
    and entity = 'chat_conversations' and entity_id = ${c.id} and at > now() - interval '24 hours' limit 1`)).rows.length > 0
  if (seen) return
  await logSensitiveRead(tx, { institutionId: actor.institutionId!, readerId: actor.id, subjectId: c.studentId ?? c.createdBy, moduleId: 'chat', kind: 'chat.conversation',
    entity: 'chat_conversations', entityId: c.id, purpose: 'Safeguarding review' })
  await logChat(tx, actor, 'chat.reviewed', 'chat_conversations', c.id, { kind: c.kind })
}

/** A safeguarded conversation an administrator may read, with the log written; used by the file download too. */
export async function openForReview(tx: Tx, actor: Actor, conversationId: string): Promise<Reviewable> {
  const c = await loadSafeguarded(tx, conversationId)
  await logReview(tx, actor, c)
  return c
}

const PAGE = 50
export interface ReviewRow { id: string; kind: string; members: string; studentName: string | null; lastMessageAt: string | null; messages: number }

/** Safeguarded conversations, newest activity first, 50 to a page. Names and counts only: no message text. */
export async function reviewList(actor: Actor, input: unknown): Promise<{ rows: ReviewRow[]; total: number; page: number; pageSize: number }> {
  const inst = tenant(actor, ADMIN)
  const d = reviewListSchema.parse(input)
  const page = d.page ?? 1
  return withTenant(inst, async (tx) => {
    await requireAdmin(tx, actor)
    const rows = (await tx.execute(sql`select c.id, c.kind,
        coalesce((select string_agg(t.name, ', ' order by t.joined_at) from (select coalesce(nullif(btrim(u.name), ''), 'Someone') as name, mm.joined_at from chat_members mm join users u on u.id = mm.user_id
                   where mm.conversation_id = c.id order by mm.joined_at limit 6) t), '') as members,
        nullif(btrim(s.name), '') as "studentName",
        (select ${iso('max(x.created_at)')} from chat_messages x where x.conversation_id = c.id) as "lastMessageAt",
        (select count(*)::int from chat_messages x where x.conversation_id = c.id) as messages
      from chat_conversations c left join users s on s.id = c.student_id
     where c.safeguarded order by coalesce((select max(x.created_at) from chat_messages x where x.conversation_id = c.id), c.created_at) desc, c.id
     limit ${PAGE} offset ${(page - 1) * PAGE}`)).rows as unknown as ReviewRow[]
    const total = (await tx.execute(sql`select count(*)::int as n from chat_conversations where safeguarded`)).rows[0] as { n: number }
    return { rows, total: total.n, page, pageSize: PAGE }
  })
}

export interface ReviewMessage {
  id: string; seq: number; authorId: string; authorName: string; authorRole: string; body: string; deleted: boolean; deletedByName: string | null; edited: boolean
  threadRootId: string | null; createdAt: string; attachments: { id: string; name: string }[]; history: { version: number; body: string; replacedAt: string }[]
}

/** The conversation as it really is: deleted messages with their text, edited ones with every earlier version. Logged once per 24 hours. */
export async function reviewMessages(actor: Actor, input: unknown): Promise<{ conversation: { id: string; kind: string; studentName: string | null; members: { id: string; name: string; role: string }[] }; messages: ReviewMessage[] }> {
  const inst = tenant(actor, ADMIN)
  const d = reviewMessagesSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await requireAdmin(tx, actor)
    const c = await openForReview(tx, actor, d.conversation)
    const meta = (await tx.execute(sql`select nullif(btrim(s.name), '') as "studentName",
        coalesce((select json_agg(json_build_object('id', u.id, 'name', coalesce(nullif(btrim(u.name), ''), 'Someone'), 'role', mm.role) order by mm.joined_at)
                    from chat_members mm join users u on u.id = mm.user_id where mm.conversation_id = ${c.id}), '[]'::json) as members
      from chat_conversations cc left join users s on s.id = cc.student_id where cc.id = ${c.id}`)).rows[0] as { studentName: string | null; members: { id: string; name: string; role: string }[] }
    const rows = (await tx.execute(sql`select * from (
      select m.id, m.seq::int as seq, m.author_id as "authorId", coalesce(nullif(btrim(u.name), ''), 'Someone') as "authorName", u.role as "authorRole", m.body,
             m.deleted_at is not null as deleted, nullif(btrim(du.name), '') as "deletedByName", m.version > 1 as edited, m.thread_root_id as "threadRootId", ${iso('m.created_at')} as "createdAt",
             coalesce((select json_agg(json_build_object('id', a.document_id, 'name', a.name) order by a.name) from chat_attachments a where a.message_id = m.id), '[]'::json) as attachments,
             coalesce((select json_agg(json_build_object('version', v.version, 'body', v.body, 'replacedAt', ${iso('v.replaced_at')}) order by v.version) from chat_message_versions v where v.message_id = m.id), '[]'::json) as history
        from chat_messages m join users u on u.id = m.author_id left join users du on du.id = m.deleted_by
       where m.conversation_id = ${c.id} ${d.before !== undefined ? sql`and m.seq < ${d.before}` : sql``} order by m.seq desc limit ${PAGE}) t order by seq asc`)).rows as unknown as ReviewMessage[]
    return { conversation: { id: c.id, kind: c.kind, studentName: meta.studentName, members: meta.members }, messages: rows }
  })
}

/** Upper bound on rows in one export; a longer conversation is cut there, and the file says so. */
const EXPORT_MAX_ROWS = 50_000

/** The whole conversation as a CSV file, formulas neutralised (P1-09a). Audited with the count, never the text. */
export async function exportConversation(actor: Actor, input: unknown, max = EXPORT_MAX_ROWS): Promise<Response> {
  const inst = tenant(actor, ADMIN)
  const d = exportSchema.parse(input)
  return withTenant(inst, async (tx) => {
    await requireAdmin(tx, actor)
    const c = await openForReview(tx, actor, d.conversation)
    const rows = (await tx.execute(sql`select ${iso('m.created_at')} as sent, coalesce(nullif(btrim(u.name), ''), 'Someone') as author, u.role as role,
        r.seq::text as thread, m.body, m.version > 1 as edited, m.deleted_at is not null as deleted
      from chat_messages m join users u on u.id = m.author_id left join chat_messages r on r.id = m.thread_root_id
     where m.conversation_id = ${c.id} order by m.seq limit ${max + 1}`)).rows as { sent: string; author: string; role: string; thread: string | null; body: string; edited: boolean; deleted: boolean }[]
    const truncated = rows.length > max
    if (truncated) rows.length = max
    await logChat(tx, actor, 'chat.exported', 'chat_conversations', c.id, truncated ? { rows: rows.length, truncated: true } : { rows: rows.length })
    const lines = [['sent_at', 'author', 'role', 'thread', 'body', 'edited', 'deleted'].join(',')]
    for (const r of rows) lines.push([r.sent, r.author, r.role, r.thread ?? '', r.body, r.edited ? 'yes' : 'no', r.deleted ? 'yes' : 'no'].map(csvCell).join(','))
    if (truncated) lines.push(csvCell(`[export stopped at ${max} messages; the rest of the conversation is not in this file]`))
    // a byte order mark so Excel reads Devanagari and other non-Latin text as UTF-8
    return new Response('\uFEFF' + lines.join('\r\n') + '\r\n', { headers: {
      'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="chat-${c.id.slice(0, 8)}.csv"`, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    } })
  })
}
