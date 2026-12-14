import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { readUpload, UploadError, type ReadUpload } from '@campusos/module-framework'
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_TYPES, readAttachment, storeAttachment } from '@campusos/module-documents/api'
import { ChatError, currentRole, filesTooLarge, isAdmin, isStaff, notFound, tooManyFiles, type Actor, type Tx } from './core'
import { openForReview } from './review'
import { attachmentSchema } from './schemas'

/** Decision 1961: four files, 10 MiB each, 11 MiB together (NEW-947). */
export const MAX_FILES = 4
const MAX_TOTAL_BYTES = 11 * 1024 * 1024

/** Count and total size, from the base64 itself (a sender's `size` is a claim), before any file is decoded. */
export function checkFiles(files: unknown[]) {
  if (files.length > MAX_FILES) throw tooManyFiles()
  let total = 0
  for (const f of files) {
    const b64 = (f as { base64?: unknown } | null)?.base64
    if (typeof b64 === 'string') total += Math.floor((b64.length * 3) / 4)
  }
  if (total > MAX_TOTAL_BYTES) throw filesTooLarge()
}

/** Decode and check each file: its size, its declared type and, for a PDF or an image, its signature. */
export function readFiles(files: unknown[]): ReadUpload[] {
  try {
    return files.map((f) => readUpload(f, { maxBytes: ATTACHMENT_MAX_BYTES, types: ATTACHMENT_TYPES, what: 'the file' }))
  } catch (e) {
    if (e instanceof UploadError) throw new ChatError(400, e.code, e.message)
    throw e
  }
}

/** File the bytes with documents and note them on the message. */
export async function attachFiles(tx: Tx, institutionId: string, uploaderId: string, messageId: string, files: ReadUpload[]) {
  for (const f of files) {
    const name = f.name.trim().slice(0, 140) || 'file'
    const stored = await storeAttachment(tx, { institutionId, uploaderId, title: name, file: f })
    await tx.execute(sql`insert into chat_attachments (institution_id, message_id, document_id, name) values (${institutionId}, ${messageId}, ${stored.id}, ${name})`)
  }
}

/** RFC 5987: the name survives any browser, and an ASCII fallback for the old ones. */
function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

/** The attachment as a download: never rendered in the page that links it (decision 1961). */
export function attachmentResponse(name: string, mediaType: string, body: Buffer): Response {
  return new Response(body as BodyInit, { headers: {
    'content-type': mediaType, 'content-disposition': disposition(name), 'x-content-type-options': 'nosniff',
    'content-security-policy': 'sandbox', 'cache-control': 'private, no-store',
  } })
}

interface Found { name: string; documentId: string; conversationId: string; kind: string; safeguarded: boolean; memberRole: string | null; deleted: boolean }
/** The attachment row with the caller's membership in its conversation, or null. */
export async function findAttachment(tx: Tx, actor: Actor, documentId: string): Promise<Found | null> {
  return ((await tx.execute(sql`select a.name, a.document_id as "documentId", c.id as "conversationId", c.kind, c.safeguarded, mm.role as "memberRole", m.deleted_at is not null as deleted
    from chat_attachments a
    join chat_messages m on (m.institution_id, m.id) = (a.institution_id, a.message_id)
    join chat_conversations c on (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
    left join chat_members mm on (mm.institution_id, mm.conversation_id, mm.user_id) = (c.institution_id, c.id, ${actor.id})
   where a.document_id = ${documentId}`)).rows[0] as Found | undefined) ?? null
}

/**
 * A member downloads, and an administrator reviewing a safeguarded conversation (the download is logged as a review,
 * decision 1955); everyone else, and every student, gets the same 404.
 */
export async function downloadAttachment(actor: Actor, input: unknown): Promise<Response> {
  if (!actor.institutionId) throw new ChatError(400, 'no_institution', 'An institution is required.')
  const d = attachmentSchema.parse(input)
  return withTenant(actor.institutionId, async (tx) => {
    const role = await currentRole(tx, actor)
    if (role === 'student') throw notFound()
    const a = await findAttachment(tx, actor, d.id)
    if (!a) throw notFound()
    const member = a.memberRole !== null && !a.deleted && (isStaff(role) || !['channel', 'private_channel', 'dm', 'group'].includes(a.kind))
    const reviewer = !member && a.memberRole === null && a.safeguarded && isAdmin(role)
    if (!member && !reviewer) throw notFound()
    if (reviewer) await openForReview(tx, actor, a.conversationId)
    const file = await readAttachment(tx, a.documentId)
    return attachmentResponse(a.name, file.mediaType, file.body)
  })
}
