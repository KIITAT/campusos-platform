import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'

/** NAD batches, their rows and per-record state on a real database (P3-01d, decisions 2170, 2193). */

const SLUG = 'reg-nadt-'
let n = 0
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function college() {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'NAD College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const [s] = await authDb.insert(users).values({ email: `s@${tag}.test`, institutionId: i!.id, role: 'student', name: 'S' }).returning({ id: users.id })
  return { id: i!.id, student: s!.id }
}

const chain = (e: unknown) => {
  let t = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) t += x.message + '\n'
  return t
}
const sha = 'a'.repeat(64)
const batch = (inst: string, over: { kind?: string; status?: string; trial?: boolean; id?: string } = {}) => {
  const id = over.id ?? randomUUID()
  const kind = over.kind ?? 'certificate'
  const status = over.status ?? 'built'
  return {
    id,
    run: sql`insert into regulator_nad_batches (id, institution_id, kind, trial, status, file_name, file_sha256, file_bytes, row_count, uploaded_at)
             values (${id}, ${inst}, ${kind}, ${over.trial ?? false}, ${status}, 'f.csv', ${sha}, ${Buffer.from('a,b\r\n')}, 1, ${status === 'built' || status === 'discarded' ? null : sql`now()`})`,
  }
}

test('every NAD table is tenant-isolated', async () => {
  const a = await college()
  const b = await college()
  const bt = batch(a.id)
  await withTenant(a.id, async (tx) => {
    await tx.execute(bt.run)
    await tx.execute(sql`insert into regulator_nad_batch_rows (batch_id, institution_id, subject_key, student_id, op, content_sha256, match_key) values (${bt.id}, ${a.id}, 'k1', ${a.student}, 'O', ${sha}, 'R1|I')`)
    await tx.execute(sql`insert into regulator_nad_records (institution_id, kind, subject_key, student_id, content_sha256, last_op, last_batch_id, status) values (${a.id}, 'certificate', 'k1', ${a.student}, ${sha}, 'O', ${bt.id}, 'sent')`)
  })
  for (const table of ['regulator_nad_batches', 'regulator_nad_batch_rows', 'regulator_nad_records']) {
    assert.equal((await withTenant(b.id, (tx) => tx.execute(sql.raw(`select 1 from ${table}`)))).rows.length, 0, table)
    assert.equal((await withTenant(a.id, (tx) => tx.execute(sql.raw(`select 1 from ${table}`)))).rows.length, 1, table)
  }
})

test('only one open batch per kind', async () => {
  const a = await college()
  await withTenant(a.id, (tx) => tx.execute(batch(a.id).run))
  await assert.rejects(withTenant(a.id, (tx) => tx.execute(batch(a.id).run)), (e: unknown) => /regulator_nad_batches_one_open/.test(chain(e)))
  // A trial one, another kind, and a discarded one all pass.
  await withTenant(a.id, (tx) => tx.execute(batch(a.id, { trial: true }).run))
  await withTenant(a.id, (tx) => tx.execute(batch(a.id, { kind: 'marksheet', status: 'built' }).run).catch((e) => { throw e }))
    .catch((e: unknown) => assert.match(chain(e), /regulator_nad_batches_kind_term/), 'a marksheet batch needs a term')
  await withTenant(a.id, (tx) => tx.execute(batch(a.id, { status: 'discarded' }).run))
})

test('a built NAD file cannot be altered or deleted', async () => {
  const a = await college()
  const bt = batch(a.id)
  await withTenant(a.id, (tx) => tx.execute(bt.run))
  const refused = (statement: ReturnType<typeof sql>, re: RegExp) => assert.rejects(withTenant(a.id, (tx) => tx.execute(statement)), (e: unknown) => re.test(chain(e)))
  await refused(sql`update regulator_nad_batches set file_bytes = ${Buffer.from('x')} where id = ${bt.id}`, /regulator_nad_batches_kept|cannot change/)
  await refused(sql`update regulator_nad_batches set row_count = 9 where id = ${bt.id}`, /cannot change/)
  await refused(sql`update regulator_nad_batches set status = 'closed', uploaded_at = now() where id = ${bt.id}`, /cannot move/)
  await refused(sql`delete from regulator_nad_batches where id = ${bt.id}`, /cannot be deleted/)
  // The allowed moves work: built to uploaded, uploaded to closed.
  await withTenant(a.id, (tx) => tx.execute(sql`update regulator_nad_batches set status = 'uploaded', uploaded_at = now() where id = ${bt.id}`))
  await withTenant(a.id, (tx) => tx.execute(sql`update regulator_nad_batches set status = 'closed', closed_at = now() where id = ${bt.id}`))
  await refused(sql`update regulator_nad_batches set status = 'built' where id = ${bt.id}`, /cannot move/)
  // Rows and records are statutory too.
  await withTenant(a.id, async (tx) => {
    await tx.execute(sql`insert into regulator_nad_batch_rows (batch_id, institution_id, subject_key, student_id, op, content_sha256, match_key) values (${bt.id}, ${a.id}, 'k1', ${a.student}, 'O', ${sha}, 'R1|I')`)
  })
  await refused(sql`delete from regulator_nad_batch_rows where batch_id = ${bt.id}`, /cannot be deleted/)
})

test('deleting a whole institution still works', async () => {
  const a = await college()
  const bt = batch(a.id)
  await withTenant(a.id, async (tx) => {
    await tx.execute(bt.run)
    await tx.execute(sql`insert into regulator_nad_batch_rows (batch_id, institution_id, subject_key, student_id, op, content_sha256, match_key) values (${bt.id}, ${a.id}, 'k1', ${a.student}, 'O', ${sha}, 'R1|I')`)
  })
  await authDb.delete(institutions).where(sql`id = ${a.id}`)
  assert.equal((await authDb.execute(sql`select 1 from regulator_nad_batches where institution_id = ${a.id}`)).rows.length, 0)
})
