import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { after, test } from 'node:test'
import { sql } from 'drizzle-orm'
import type { PluginActor, Role } from '@campusos/module-framework'

/**
 * P2-39 d (D2921): files of homework and material live in the document store with scope `learning`. Learning owns
 * them: documents never lists, serves, ages or erases them, for administrators neither.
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
  const slug = `documents-learning-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ name: 'Test college', slug }).returning()
  const id = institution!.id
  tenants.push(id)
  const roles: Role[] = ['institution_admin', 'faculty']
  const people = await authDb.insert(users).values(roles.map((role, index) => ({ institutionId: id, role, email: `${index}@${slug}.test` }))).returning()
  const actor = (index: number): PluginActor => ({ ...people[index]!, institutionId: id })
  return { id, admin: actor(0), teacher: actor(1) }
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
const refusedBy = (constraint: string) => (e: unknown) => (e as { cause?: { constraint?: string } }).cause?.constraint === constraint

async function keep(tenant: string, uploaderId: string, bytes: Buffer, type = 'application/pdf', scope: 'chat' | 'learning' = 'learning') {
  const { withTenant } = await import('@campusos/db')
  const { storeAttachment } = await api()
  return withTenant(tenant, (tx) => storeAttachment(tx, { institutionId: tenant, uploaderId, title: 'worksheet.pdf', file: stored(bytes, type), scope }))
}
const count = async (o: Awaited<ReturnType<typeof owner>>, id: string) => (await o.query('select count(*)::int as n from documents_files where id = $1', [id])).rows[0]!.n

test('a learning file of 91 days survives the documents clean-up', async () => {
  const c = await college()
  const a = await keep(c.id, c.teacher.id, pdf(500))
  const o = await owner()
  try {
    await o.query('begin')
    await o.query('set local session_replication_role = replica')
    await o.query(`update documents_files set created_at = now() - interval '91 days' where id = $1`, [a.id])
    await o.query('commit')
    const [row] = (await o.query('select dpdp_retention.purge_documents($1) as r', [c.id])).rows
    assert.equal((row!.r as { documents_files: number }).documents_files, 0)
    assert.equal(await count(o, a.id), 1)
  } finally { await o.end() }
})

test('erasing the uploader keeps the file', async () => {
  const c = await college()
  const a = await keep(c.id, c.teacher.id, pdf(500))
  const o = await owner()
  try {
    await o.query('update users set erased_at = now() where id = $1', [c.teacher.id])
    const [row] = (await o.query('select dpdp_subject.erase_documents($1) as r', [c.teacher.id])).rows
    assert.equal((row!.r as { documents_files: number }).documents_files, 0)
    assert.equal(await count(o, a.id), 1)
  } finally { await o.end() }
})

test('an administrator neither lists nor opens it through documents', async () => {
  const c = await college()
  const { listDocuments, downloadDocument, documentDetail, readAttachment } = await api()
  const { withTenant } = await import('@campusos/db')
  const a = await keep(c.id, c.teacher.id, pdf(500))
  const page = await listDocuments(c.admin, { q: null, sort: 'newest', dir: 'desc', limit: 20, after: null } as never)
  assert.deepEqual([page.total, page.rows.length], [0, 0])
  await assert.rejects(() => documentDetail(c.admin, a.id), { code: 'document_missing', status: 404 })
  await assert.rejects(() => downloadDocument(c.admin, a.id), { code: 'document_missing' })
  // Each door names its scope: chat's does not open it, learning's does.
  await assert.rejects(() => withTenant(c.id, (tx) => readAttachment(tx, a.id)), { code: 'document_missing' })
  assert.equal((await withTenant(c.id, (tx) => readAttachment(tx, a.id, 'learning'))).sha256, a.sha256)
})

test('the application cannot delete it; the owner can', async () => {
  const c = await college()
  const { withTenant } = await import('@campusos/db')
  const a = await keep(c.id, c.teacher.id, pdf(500))
  await assert.rejects(() => withTenant(c.id, (tx) => tx.execute(sql`delete from documents_files where id = ${a.id}`)),
    (e: unknown) => /a learning file is removed by the nightly clean-up/.test(String((e as { cause?: Error }).cause?.message)))
  const o = await owner()
  try {
    await o.query('delete from documents_files where id = $1', [a.id])
    assert.equal(await count(o, a.id), 0)
  } finally { await o.end() }
})

test('webp and plain text are refused for learning and still taken for chat', async () => {
  const c = await college()
  for (const type of ['image/webp', 'text/plain']) {
    await assert.rejects(() => keep(c.id, c.teacher.id, Buffer.from('words'), type), refusedBy('documents_files_media'))
    await keep(c.id, c.teacher.id, Buffer.from('words'), type, 'chat')
  }
  await keep(c.id, c.teacher.id, Buffer.from('PK-not-checked-here'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
})

test('10 MiB is stored, one byte more is not', async () => {
  const c = await college()
  assert.equal((await keep(c.id, c.teacher.id, pdf(10 * 1024 * 1024))).size, 10 * 1024 * 1024)
  await assert.rejects(() => keep(c.id, c.teacher.id, pdf(10 * 1024 * 1024 + 1)), refusedBy('documents_files_size'))
})
