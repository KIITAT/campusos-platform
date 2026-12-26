import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { readUpload, UploadError } from '@campusos/module-framework'
import { ATTACHMENT_MAX_BYTES, attachmentResponse, DocumentError, readAttachment, storeAttachment } from '@campusos/module-documents/api'
import { BadImage, cleanPhoto } from '@campusos/module-documents/api/photo'
import { LearnError, loadPost, notYourClass, teachesTarget, tenantOf, UUID, who, withdrawn, type Actor, type Tx } from './core'
import { reader } from './read'
import { requireAdmin } from './training'
import { addFileSchema, removeFileSchema, spaceSchema, switchesSchema } from './schemas'
import { learnKeys } from '../schema'

/**
 * Files of homework (P2-39 d). The bytes are `documents_files` rows of scope `learning`; `learn_files` says what each
 * belongs to. Off until the operator gives space and the institution switches it on.
 */

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const EXTENSIONS: Record<string, string[]> = {
  'application/pdf': ['pdf'], 'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], [DOCX]: ['docx'], [XLSX]: ['xlsx'], [PPTX]: ['pptx'],
}
export const TEACHER_TYPES = Object.keys(EXTENSIONS)

/** The first four bytes of a zip archive. */
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04])

export type CleanFile = { name: string; type: string; bytes: Buffer; sha256: string }

const noFile = () => new LearnError(404, 'no_such_file', 'No such file.')
const gone = () => new LearnError(410, 'file_gone', 'This file is no longer here.')
const filesOff = () => new LearnError(409, 'files_off', 'Files are switched off here. Ask your administrator.')
const damaged = () => new LearnError(400, 'wrong_type', 'The file is damaged or is not what its name says.')
const forbidden = () => new LearnError(403, 'forbidden', 'Not permitted.')

/** A name that cannot mislead: no control or direction marks, and an extension that fits the checked type (D2927). */
export function fileName(raw: string, type: string): string {
  const clean = raw.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim()
  const dot = clean.lastIndexOf('.')
  const end = clean.slice(dot + 1).toLowerCase()
  const known = dot > 0 && EXTENSIONS[type]!.includes(end)
  const stem = Array.from(known ? clean.slice(0, dot) : clean).slice(0, 130).join('').trim() || 'file'
  return `${stem}.${known ? end : EXTENSIONS[type]![0]}`
}

/** Read, checked and cleaned before the database is touched; the hash is of the bytes that are stored. */
export function cleanFile(value: unknown, types: string[], maxBytes = ATTACHMENT_MAX_BYTES): CleanFile {
  let file
  try {
    file = readUpload(value, { maxBytes, types, what: 'the file' })
  } catch (e) {
    if (e instanceof UploadError) throw new LearnError(400, e.code, e.message)
    throw e
  }
  let bytes = file.bytes
  if (file.type === 'image/png' || file.type === 'image/jpeg') {
    try {
      bytes = cleanPhoto(bytes, file.type)
    } catch (e) {
      if (e instanceof BadImage) throw damaged()
      throw e
    }
    // An Office file is a zip archive (NEW-1921).
  } else if (file.type !== 'application/pdf' && !bytes.subarray(0, 4).equals(ZIP)) throw damaged()
  return { name: fileName(file.name, file.type), type: file.type, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}

/** Is the document store here and new enough to take a learning file? */
async function documentsOn(tx: Tx, tenant: string): Promise<boolean> {
  const found = await tx.execute(sql`select 1 from institution_modules m
     where m.institution_id = ${tenant} and m.module_id = 'documents' and m.enabled
       and exists (select 1 from pg_constraint where conrelid = to_regclass('public.documents_files') and conname = 'documents_files_scope'
                     and pg_get_constraintdef(oid) like '%''learning''%')`)
  return found.rows.length > 0
}

async function settingsOf(tx: Tx, tenant: string): Promise<{ teacherFiles: boolean; quotaMb: number }> {
  const [row] = (await tx.execute<{ teacher_files: boolean; file_quota_mb: number }>(sql`select teacher_files, file_quota_mb from learn_settings where institution_id = ${tenant}`)).rows
  return { teacherFiles: row?.teacher_files ?? false, quotaMb: row?.file_quota_mb ?? 0 }
}

/** May a file be added here now: the store, the switch and the space. */
export async function filesOn(tx: Tx, tenant: string): Promise<boolean> {
  const set = await settingsOf(tx, tenant)
  return set.teacherFiles && set.quotaMb > 0 && (await documentsOn(tx, tenant))
}

const lock = (tx: Tx, tenant: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('learning:files:' || ${tenant}::text, 0))`)

/** Bytes that are stored, each document counted once. A new statement, so it sees what the last holder of the lock left. */
async function usedBytes(tx: Tx, tenant: string): Promise<number> {
  const [row] = (await tx.execute<{ used: string }>(sql`select coalesce(sum(size_bytes), 0)::text as used
      from (select distinct document_id, size_bytes from learn_files where institution_id = ${tenant} and document_id is not null) stored`)).rows
  return Number(row!.used)
}

/** Stores the bytes and the row that says whose they are, within the space of the institution. */
export async function storeFile(tx: Tx, tenant: string, uploaderId: string, parent: { postId: string }, file: CleanFile): Promise<string> {
  await lock(tx, tenant)
  const { quotaMb } = await settingsOf(tx, tenant)
  if ((await usedBytes(tx, tenant)) + file.bytes.length > quotaMb * 1024 * 1024) {
    throw new LearnError(409, 'quota_full', 'The file space of this institution is full. Tell your administrator.')
  }
  const stored = await storeAttachment(tx, { institutionId: tenant, uploaderId, title: file.name, file, scope: 'learning' })
  const made = await tx.execute<{ id: string }>(sql`insert into learn_files (institution_id, post_id, document_id, name, media_type, size_bytes, sha256)
    values (${tenant}, ${parent.postId}, ${stored.id}, ${file.name}, ${file.type}, ${file.bytes.length}, ${file.sha256}) returning id`)
  return made.rows[0]!.id
}

type Result = { id: string; notice: string }

export async function addFile(actor: Actor, input: unknown): Promise<Result> {
  // The operator belongs to no institution, and a stored file has a member as its uploader (D2932).
  if (actor.role === 'super_admin') throw new LearnError(403, 'operator_no_files', 'Files are added by a teacher or administrator of the institution.')
  const data = addFileSchema.parse(input)
  const tenant = tenantOf(actor)
  const file = cleanFile(data.file, TEACHER_TYPES)
  return withTenant(tenant, async (tx) => {
    const { value } = await withIdempotencyKey(
      tx,
      learnKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'file', key: actor.idempotencyKey, request: { postId: data.postId, name: file.name, sha256: file.sha256 } },
      async () => {
        const post = await loadPost(tx, data.postId, true)
        if (!(await teachesTarget(tx, actor, post.target))) throw notYourClass()
        if (post.withdrawnAt) throw new LearnError(409, 'withdrawn', 'This was withdrawn and cannot be changed.')
        if (!(await filesOn(tx, tenant))) throw filesOff()
        const live = await tx.execute(sql`select 1 from learn_files where post_id = ${post.id} and removed_at is null and freed_at is null`)
        if (live.rows.length > 0) throw new LearnError(409, 'one_file', 'This already has a file. Remove it first.')
        const id = await storeFile(tx, tenant, actor.id, { postId: post.id }, file)
        // Type and size only: a file's name may name a person (D2925).
        await audit(tx, { ...who(actor, tenant), action: 'learning.file_added', entity: 'learn_files', entityId: id, reason: 'file added', detail: { type: file.type, size: file.bytes.length } })
        return { id, notice: 'File added.' }
      },
      async (id) => ({ id, notice: 'File added.' }),
    )
    return value
  })
}

type FileRow = { id: string; postId: string; documentId: string | null; name: string; mediaType: string; removed: boolean }

async function loadFile(tx: Tx, id: string): Promise<FileRow> {
  if (!new RegExp(`^${UUID}$`, 'i').test(id)) throw noFile()
  const [row] = (await tx.execute<FileRow>(sql`select id, post_id as "postId", document_id as "documentId", name, media_type as "mediaType",
    removed_at is not null as removed from learn_files where id = ${id} and post_id is not null`)).rows
  if (!row) throw noFile()
  return row
}

export async function removeFile(actor: Actor, input: unknown): Promise<Result> {
  const { fileId } = removeFileSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const file = await loadFile(tx, fileId)
    const post = await loadPost(tx, file.postId, true)
    if (!(await teachesTarget(tx, actor, post.target))) throw notYourClass()
    const done = await tx.execute(sql`update learn_files set removed_at = now() where id = ${file.id} and removed_at is null returning id`)
    if (done.rows.length > 0) await audit(tx, { ...who(actor, tenant), action: 'learning.file_removed', entity: 'learn_files', entityId: file.id, reason: 'file removed' })
    return { id: file.id, notice: "File removed. Its space is free after tonight's clean-up." }
  })
}

/** The download, to whoever may read the post now; a stranger is told no more than for a file that does not exist. */
export async function openFile(actor: Actor, fileId: string): Promise<Response> {
  return withTenant(tenantOf(actor), async (tx) => {
    const file = await loadFile(tx, fileId)
    const post = await loadPost(tx, file.postId)
    const as = await reader(tx, actor, post).catch((e: unknown) => {
      throw e instanceof LearnError && e.status === 404 ? noFile() : e
    })
    if (post.withdrawnAt && as.as !== 'staff') throw withdrawn()
    if (file.removed || !file.documentId) throw gone()
    try {
      const stored = await readAttachment(tx, file.documentId, 'learning')
      return attachmentResponse(file.name, file.mediaType, stored.body)
    } catch (e) {
      if (e instanceof DocumentError) throw new LearnError(409, e.code, e.message)
      throw e
    }
  })
}

export interface SettingsView {
  documentsOn: boolean
  teacherFiles: boolean
  quotaMb: number
  usedBytes: number
  /** Files that are stored. */
  count: number
  largest: { name: string; size: number; className: string; postId: string; addedOn: string; removed: boolean }[]
}

export async function settingsView(actor: Actor): Promise<SettingsView> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    const [{ n } = { n: 0 }] = (await tx.execute<{ n: number }>(sql`select count(distinct document_id)::int as n from learn_files where institution_id = ${tenant} and document_id is not null`)).rows
    const largest = await tx.execute<SettingsView['largest'][number] & Record<string, unknown>>(sql`
      select f.name, f.size_bytes as size, f.removed_at is not null as removed, p.id as "postId", to_char(f.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "addedOn",
             coalesce(c.code || ' ' || c.title || ', ', '') || pr.code || ' ' || sec.label as "className"
        from learn_files f
        join learn_posts p on p.id = f.post_id
        join learn_spaces s on s.id = p.space_id
        left join academic_offerings o on o.id = s.offering_id
        left join academic_courses c on c.id = o.course_id
        join academic_sections sec on sec.id = coalesce(s.section_id, o.section_id)
        join academic_programs pr on pr.id = sec.program_id
       where f.institution_id = ${tenant} and f.student_id is null and f.document_id is not null
       order by f.size_bytes desc, f.created_at, f.id
       limit 20`)
    return { documentsOn: await documentsOn(tx, tenant), ...(await settingsOf(tx, tenant)), usedBytes: await usedBytes(tx, tenant), count: n, largest: largest.rows }
  })
}

/** Old and new, one row each, made on first use. */
async function change(tx: Tx, actor: Actor, tenant: string, set: { teacherFiles?: boolean; quotaMb?: number }, reason: string): Promise<string> {
  const before = await settingsOf(tx, tenant)
  const after = { ...before, ...set }
  await tx.execute(sql`insert into learn_settings (institution_id, teacher_files, file_quota_mb) values (${tenant}, ${after.teacherFiles}, ${after.quotaMb})
    on conflict (institution_id) do update set ${set.quotaMb === undefined ? sql`teacher_files = excluded.teacher_files` : sql`file_quota_mb = excluded.file_quota_mb`}, updated_at = now()`)
  await audit(tx, { ...who(actor, tenant), action: 'learning.files_settings', entity: 'learn_settings', entityId: tenant, reason, detail: { before, after } })
  return randomUUID()
}

export async function saveSwitches(actor: Actor, input: unknown): Promise<Result> {
  const data = switchesSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    const teacherFiles = data.teacherFiles === 'on'
    if (teacherFiles && ((await settingsOf(tx, tenant)).quotaMb === 0 || !(await documentsOn(tx, tenant)))) throw filesOff()
    return { id: await change(tx, actor, tenant, { teacherFiles }, 'file switch changed'), notice: 'Saved.' }
  })
}

/** Only the operator of the server gives space: the disk is shared with other institutions (D2923). */
export async function saveSpace(actor: Actor, input: unknown): Promise<Result> {
  if (actor.role !== 'super_admin') throw forbidden()
  const data = spaceSchema.parse(input)
  const tenant = tenantOf(actor)
  if (data.quotaMb > 0 && data.backups !== 'yes') throw new LearnError(400, 'backups_first', 'Old backups must be deleted on this server before files are stored.')
  return withTenant(tenant, async (tx) => ({ id: await change(tx, actor, tenant, { quotaMb: data.quotaMb }, 'file space changed'), notice: 'Saved.' }))
}
