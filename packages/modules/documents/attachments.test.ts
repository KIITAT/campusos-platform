import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { after, test } from 'node:test'
import { sql } from 'drizzle-orm'
import type { PluginActor, Role } from '@campusos/module-framework'

/**
 * P2-28b: chat attachments live in the documents store (decision 1961) but only chat serves them.
 * Documents' own list and reads never show a `chat` row, its purge and erasure leave chat's files to chat,
 * and the 0000 limits for every other scope stay as they were.
 */

const tenants: string[] = []
after(async () => {
  if (tenants.length === 0) return
  const { authDb, institutions } = await import('@campusos/db')
  const { inArray } = await import('drizzle-orm')
  await authDb.delete(institutions).where(inArray(institutions.id, tenants))
})

async function college() {
  const { authDb, institutions, users } = await import('@campusos/db')
  const slug = `documents-attach-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ name: 'Test college', slug }).returning()
  const id = institution!.id
  tenants.push(id)
  const roles: Role[] = ['institution_admin', 'faculty', 'student']
  const people = await authDb.insert(users).values(roles.map((role, index) => ({ institutionId: id, role, email: `${index}@${slug}.test` }))).returning()
  const actor = (index: number): PluginActor => ({ ...people[index]!, institutionId: id })
  return { id, admin: actor(0), teacher: actor(1), student: actor(2) }
}

async function owner() {
  const { Client } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as { Client: new (o: { connectionString?: string }) => { connect(): Promise<void>; query(q: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } }
  const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await c.connect()
  return c
}

const api = () => import('./api')
const stored = (bytes: Buffer, type = 'application/pdf') => ({ type, bytes, sha256: createHash('sha256').update(bytes).digest('hex') })
const pdf = (size: number) => { const b = Buffer.alloc(size, 0x20); b.write('%PDF-1.4\n'); return b }
const violates = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code === '23514' || (e as { code?: string }).code === '23514'

async function attach(tenant: string, uploaderId: string, bytes: Buffer, title = 'notes.pdf', type = 'application/pdf') {
  const { withTenant } = await import('@campusos/db')
  const { storeAttachment } = await api()
  return withTenant(tenant, (tx) => storeAttachment(tx, { institutionId: tenant, uploaderId, title, file: stored(bytes, type) }))
}

test('an administrator cannot list or open a chat attachment through documents', async () => {
  const c = await college()
  const { listDocuments, downloadDocument, documentDetail } = await api()
  const a = await attach(c.id, c.teacher.id, pdf(2000))
  const page = await listDocuments(c.admin, { q: null, sort: 'newest', dir: 'desc', limit: 20, after: null } as never)
  assert.equal(page.total, 0)
  assert.equal(page.rows.length, 0)
  await assert.rejects(() => downloadDocument(c.admin, a.id), { code: 'document_missing', status: 404 })
  await assert.rejects(() => documentDetail(c.admin, a.id), { code: 'document_missing' })
  await assert.rejects(() => downloadDocument(c.teacher, a.id), { code: 'document_missing' })
})

test('a chat attachment accepts 10 MiB and refuses 10 MiB plus one byte', async () => {
  const c = await college()
  const ok = await attach(c.id, c.teacher.id, pdf(10 * 1024 * 1024), 'big.pdf')
  assert.equal(ok.size, 10 * 1024 * 1024)
  await assert.rejects(() => attach(c.id, c.teacher.id, pdf(10 * 1024 * 1024 + 1), 'toobig.pdf'), violates)
})

test('chat attachments take the wider types and office files do not', async () => {
  const c = await college()
  const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  await attach(c.id, c.teacher.id, Buffer.from('PK-not-checked-here'), 'a.docx', docx)
  await attach(c.id, c.teacher.id, Buffer.from('plain words'), 'a.txt', 'text/plain')
  await assert.rejects(() => attach(c.id, c.teacher.id, Buffer.from('MZ'), 'a.exe', 'application/x-msdownload'), violates)
  const { withTenant } = await import('@campusos/db')
  await assert.rejects(() => withTenant(c.id, async (tx) => {
    const body = Buffer.from('plain words')
    await tx.execute(sql`insert into documents_files (institution_id, subject_user_id, kind, scope, title, media_type, body, sha256)
      values (${c.id}, ${c.student.id}, 'record', 'office', 'office text', 'text/plain', ${body}, ${createHash('sha256').update(body).digest('hex')})`)
  }), violates)
})

test('office files keep the 5 MiB limit and the signer rules', async () => {
  const c = await college()
  const { withTenant } = await import('@campusos/db')
  const insert = (scope: string, kind: string, body: Buffer, retention = false) => withTenant(c.id, async (tx) => {
    const hash = createHash('sha256').update(body).digest('hex')
    if (retention) await tx.execute(sql`insert into documents_files (institution_id, subject_user_id, kind, scope, title, media_type, body, sha256, retention_basis, authority_ref, retain_until)
      values (${c.id}, ${c.student.id}, ${kind}, ${scope}, 'x', 'application/pdf', ${body}, ${hash}, 'specified_purpose', 'Offer records policy', now() + interval '30 days')`)
    else await tx.execute(sql`insert into documents_files (institution_id, subject_user_id, kind, scope, title, media_type, body, sha256)
      values (${c.id}, ${c.student.id}, ${kind}, ${scope}, 'x', 'application/pdf', ${body}, ${hash})`)
  })
  await insert('office', 'record', pdf(5 * 1024 * 1024))
  await assert.rejects(() => insert('office', 'record', pdf(5 * 1024 * 1024 + 1)), violates)
  await assert.rejects(() => insert('signer', 'offer', pdf(100)), violates)
  await insert('signer', 'offer', pdf(100), true)
  // an attachment kind belongs to the chat scope alone
  await assert.rejects(() => insert('office', 'attachment', pdf(100)), violates)
  await assert.rejects(() => insert('chat', 'record', pdf(100)), violates)
})

test('chat attachments can be deleted, records cannot', async () => {
  const c = await college()
  const { withTenant } = await import('@campusos/db')
  const a = await attach(c.id, c.teacher.id, pdf(500))
  const del = await withTenant(c.id, async (tx) => (await tx.execute(sql`delete from documents_files where id = ${a.id} returning id`)).rows.length)
  assert.equal(del, 1)
  const body = pdf(500)
  const record = await withTenant(c.id, async (tx) => (await tx.execute(sql`insert into documents_files (institution_id, subject_user_id, kind, scope, title, media_type, body, sha256)
    values (${c.id}, ${c.student.id}, 'record', 'office', 'r', 'application/pdf', ${body}, ${createHash('sha256').update(body).digest('hex')}) returning id`)).rows[0] as { id: string })
  await assert.rejects(() => withTenant(c.id, (tx) => tx.execute(sql`delete from documents_files where id = ${record.id}`)), violates)
})

test('documents purge and erasure leave chat attachments to chat', async () => {
  const c = await college()
  const a = await attach(c.id, c.teacher.id, pdf(500))
  const b = await attach(c.id, c.student.id, pdf(600), 'student.pdf')
  const o = await owner()
  try {
    await o.query('begin')
    await o.query('set local session_replication_role = replica')
    await o.query(`update documents_files set created_at = now() - interval '100 days' where id = $1`, [a.id])
    await o.query('commit')
    await o.query('select dpdp_retention.purge_documents($1)', [c.id])
    assert.equal((await o.query('select count(*)::int as n from documents_files where id = $1', [a.id])).rows[0]!.n, 1, 'a 100-day-old attachment survives the documents purge')
    await o.query('update users set erased_at = now() where id = $1', [c.student.id])
    await o.query('select dpdp_subject.erase_documents($1)', [c.student.id])
    assert.equal((await o.query('select count(*)::int as n from documents_files where id = $1', [b.id])).rows[0]!.n, 1, 'an erased uploader keeps the attachment row until chat decides')
  } finally { await o.end() }
})
