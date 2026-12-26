import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { academy, cleanup, college, ownerClient } from './fixtures.test'

after(cleanup)

/**
 * P2-28b: up to four scanned files travel with a message, through the documents store (decision 1961).
 * The scanner in the web host runs before any of this; here the module's own rules.
 */

const api = () => import('./api')
const code = (e: unknown) => (e as { code?: string }).code
const status = (e: unknown) => (e as { status?: number }).status

const pdf = (size = 400, mark = 'x') => { const b = Buffer.alloc(size, 0x20); b.write(`%PDF-1.4 ${mark}\n`); return b }
const file = (bytes: Buffer, name = 'notes.pdf', type = 'application/pdf') => ({ name, type, size: bytes.length, base64: bytes.toString('base64') })

async function enableDocuments(institutionId: string) {
  const { authDb, institutionModules } = await import('@campusos/db')
  await authDb.insert(institutionModules).values({ institutionId, moduleId: 'documents', enabled: true })
    .onConflictDoUpdate({ target: [institutionModules.institutionId, institutionModules.moduleId], set: { enabled: true } })
}

/** admin 0, faculty F 1 and G 2, student S 3, parents P 4 and P2 5; documents on; a DM F-G and a guardian conversation P-F. */
async function school(documents = true) {
  const { createConversation } = await api()
  const c = await college()
  if (documents) await enableDocuments(c.id)
  const owner = await ownerClient()
  await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(3).id, parent: c.actor(4).id })
  const dm = await createConversation(c.actor(1), { kind: 'dm', userId: c.actor(2).id })
  const guardian = await createConversation(c.actor(4), { kind: 'guardian', studentId: c.actor(3).id, staffId: c.actor(1).id })
  return { c, owner, dm: dm.id, guardian: guardian.id, admin: c.actor(0), F: c.actor(1), G: c.actor(2), S: c.actor(3), P: c.actor(4), P2: c.actor(5) }
}

test('a member downloads, a non-member gets 404', async () => {
  const { sendMessage, downloadAttachment, listMessages } = await api()
  const s = await school()
  try {
    const bytes = pdf(3000, 'one')
    const sent = await sendMessage(s.F, { conversationId: s.dm, body: 'here you go', files: [file(bytes, 'résumé 1.pdf')] })
    const list = await listMessages(s.G, { conversationId: s.dm })
    const att = list.messages.find((m) => m.id === sent.id)!.attachments
    assert.equal(att.length, 1)
    assert.equal(att[0]!.name, 'résumé 1.pdf')
    const res = await downloadAttachment(s.G, { id: att[0]!.id })
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes)
    assert.equal(res.headers.get('content-type'), 'application/pdf')
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment; filename="r_sum_ 1\.pdf"; filename\*=UTF-8''r%C3%A9sum%C3%A9%201\.pdf$/)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('content-security-policy'), 'sandbox')
    // a staff member outside the conversation, a parent outside it, and a stranger id: the same 404
    for (const who of [s.admin, s.P, s.P2]) {
      await assert.rejects(() => downloadAttachment(who, { id: att[0]!.id }), (e) => status(e) === 404 && code(e) === 'not_found')
    }
    await assert.rejects(() => downloadAttachment(s.G, { id: '00000000-0000-4000-8000-000000000000' }), (e) => status(e) === 404)
    await assert.rejects(() => downloadAttachment(s.S, { id: att[0]!.id }), (e) => status(e) === 404)
  } finally { await s.owner.end() }
})

test('a fifth file is refused', async () => {
  const { sendMessage } = await api()
  const s = await school()
  try {
    const files = [1, 2, 3, 4, 5].map((i) => file(pdf(300, String(i)), `f${i}.pdf`))
    await assert.rejects(() => sendMessage(s.F, { conversationId: s.dm, body: 'five', files }), (e) => code(e) === 'too_many_files' && status(e) === 400)
    const four = await sendMessage(s.F, { conversationId: s.dm, body: 'four', files: files.slice(0, 4) })
    assert.ok(four.id)
  } finally { await s.owner.end() }
})

test('an executable type is refused', async () => {
  const { sendMessage } = await api()
  const s = await school()
  try {
    await assert.rejects(() => sendMessage(s.F, { conversationId: s.dm, body: 'run it', files: [file(Buffer.from('MZ\x90\x00'), 'a.exe', 'application/x-msdownload')] }),
      (e) => code(e) === 'wrong_type' && status(e) === 400)
    // a renamed executable is not a PDF
    await assert.rejects(() => sendMessage(s.F, { conversationId: s.dm, body: 'run it', files: [file(Buffer.from('MZ\x90\x00'), 'a.pdf')] }), (e) => code(e) === 'wrong_type')
    const n = (await s.owner.query('select count(*)::int as n from chat_messages where conversation_id = $1', [s.dm])).rows[0]!.n
    assert.equal(n, 0, 'a refused message leaves no row behind')
  } finally { await s.owner.end() }
})

test('two 6 MiB files are refused', async () => {
  const { sendMessage } = await api()
  const s = await school()
  try {
    const six = 6 * 1024 * 1024
    await assert.rejects(() => sendMessage(s.F, { conversationId: s.dm, body: 'big', files: [file(pdf(six, 'a')), file(pdf(six, 'b'))] }),
      (e) => code(e) === 'files_too_large' && status(e) === 400)
    const ten = await sendMessage(s.F, { conversationId: s.dm, body: 'one big', files: [file(pdf(10 * 1024 * 1024, 'c'))] })
    assert.ok(ten.id)
    await assert.rejects(() => sendMessage(s.F, { conversationId: s.dm, body: 'too big', files: [file(pdf(10 * 1024 * 1024 + 1, 'd'))] }), (e) => code(e) === 'too_large')
  } finally { await s.owner.end() }
})

test('files need the documents module', async () => {
  const { sendMessage } = await api()
  const s = await school(false)
  try {
    await assert.rejects(() => sendMessage(s.F, { conversationId: s.dm, body: 'file', files: [file(pdf())] }), (e) => code(e) === 'files_unavailable' && status(e) === 409)
    assert.ok((await sendMessage(s.F, { conversationId: s.dm, body: 'text still works' })).id)
  } finally { await s.owner.end() }
})

test('a parent attaches only in a guardian conversation', async () => {
  const { sendMessage, listMessages } = await api()
  const s = await school()
  try {
    const ok = await sendMessage(s.P, { conversationId: s.guardian, body: 'her report', files: [file(pdf(500, 'p'), 'report.pdf')] })
    assert.ok(ok.id)
    assert.equal((await listMessages(s.F, { conversationId: s.guardian })).messages[0]!.attachments[0]!.name, 'report.pdf')
    await assert.rejects(() => sendMessage(s.S, { conversationId: s.guardian, body: 'x', files: [file(pdf())] }), (e) => status(e) === 403)
  } finally { await s.owner.end() }
})

test('erasing the author deletes attachments of non-safeguarded messages only', async () => {
  const { sendMessage } = await api()
  const { eraseSubject } = await import('@campusos/db')
  const s = await school()
  try {
    await sendMessage(s.F, { conversationId: s.dm, body: 'staff file', files: [file(pdf(500, 'dm'), 'dm.pdf')] })
    await sendMessage(s.F, { conversationId: s.guardian, body: 'guardian file', files: [file(pdf(600, 'g'), 'g.pdf')] })
    const docs = async () => (await s.owner.query(`select d.title from documents_files d where d.institution_id = $1 and d.scope = 'chat' order by d.title`, [s.c.id])).rows.map((r) => r.title)
    assert.deepEqual(await docs(), ['dm.pdf', 'g.pdf'])
    await eraseSubject(s.c.id, s.F.id, { actorId: s.admin.id, reason: 'test erasure of a teacher' })
    assert.deepEqual(await docs(), ['g.pdf'], 'the guardian attachment stays with its message')
    const names = (await s.owner.query('select a.name from chat_attachments a where a.institution_id = $1 order by a.name', [s.c.id])).rows.map((r) => r.name)
    assert.deepEqual(names, ['g.pdf'])
  } finally { await s.owner.end() }
})

test('the retention purge deletes the attachments of the messages it removes', async () => {
  const { sendMessage } = await api()
  const s = await school()
  try {
    await sendMessage(s.F, { conversationId: s.dm, body: 'old file', files: [file(pdf(500, 'old'), 'old.pdf')] })
    await sendMessage(s.F, { conversationId: s.dm, body: 'new file', files: [file(pdf(500, 'new'), 'new.pdf')] })
    await s.owner.query('begin')
    await s.owner.query('set local session_replication_role = replica')
    await s.owner.query(`update chat_messages set created_at = now() - interval '400 days' where conversation_id = $1 and body = 'old file'`, [s.dm])
    await s.owner.query('commit')
    await s.owner.query('select dpdp_retention.purge_chat($1)', [s.c.id])
    const docs = (await s.owner.query(`select title from documents_files where institution_id = $1 and scope = 'chat'`, [s.c.id])).rows.map((r) => r.title)
    assert.deepEqual(docs, ['new.pdf'])
  } finally { await s.owner.end() }
})

/** Run SQL as the application role inside a tenant, the way every module does. */
async function asApp<T>(institutionId: string, f: (q: (s: string) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  return withTenant(institutionId, async (tx) => f(async (text) => tx.execute(sql.raw(text)) as unknown as { rows: Record<string, unknown>[] }))
}
const sqlCode = (e: unknown) => (e as { cause?: { code?: string }; code?: string }).cause?.code ?? (e as { code?: string }).code
const refused = (e: unknown) => sqlCode(e) === '23514' || sqlCode(e) === '42501'

test('the application role cannot delete, rename or unlink attachments, even with the blanket grant back (NEW-1010)', async () => {
  const { sendMessage } = await api()
  const s = await school()
  try {
    // migrate.mjs's blanket grant gives the application role UPDATE and DELETE on both tables on every deploy
    await s.owner.query('grant select, insert, update, delete on chat_attachments, documents_files to campusos_app')
    await sendMessage(s.F, { conversationId: s.dm, body: 'staff file', files: [file(pdf(500, 'dm'), 'dm.pdf')] })
    await sendMessage(s.F, { conversationId: s.guardian, body: 'guardian file', files: [file(pdf(600, 'g'), 'g.pdf')] })
    const ids = async (conv: string) => (await s.owner.query(
      `select a.document_id from chat_attachments a join chat_messages m on m.id = a.message_id where m.conversation_id = $1`, [conv])).rows[0]!.document_id as string
    const dmDoc = await ids(s.dm)
    const gdDoc = await ids(s.guardian)
    // the safeguarded record: no unlink, no rename, no deleting the file
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_attachments where document_id = '${gdDoc}'`)), refused)
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_attachments set name = 'renamed' where document_id = '${gdDoc}'`)), refused)
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from documents_files where id = '${gdDoc}'`)), refused)
    // an unsafeguarded file of a person who is not erased is kept too
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_attachments where document_id = '${dmDoc}'`)), refused)
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_attachments set name = 'renamed' where document_id = '${dmDoc}'`)), refused)
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from documents_files where id = '${dmDoc}'`)), refused)
    const left = (await s.owner.query(`select (select count(*) from chat_attachments where institution_id = $1)::int a, (select count(*) from documents_files where institution_id = $1 and scope = 'chat')::int d, (select string_agg(name, ',' order by name) from chat_attachments where institution_id = $1) n`, [s.c.id])).rows[0]
    assert.deepEqual(left, { a: 2, d: 2, n: 'dm.pdf,g.pdf' })
  } finally {
    await s.owner.query('revoke update on chat_attachments from campusos_app')
    await s.owner.end()
  }
})

test('erasure still deletes an erased person\'s unsafeguarded file as the application role after the guard (NEW-1010)', async () => {
  const { sendMessage } = await api()
  const { eraseSubject } = await import('@campusos/db')
  const s = await school()
  try {
    await s.owner.query('grant select, insert, update, delete on chat_attachments, documents_files to campusos_app')
    await sendMessage(s.F, { conversationId: s.dm, body: 'staff file', files: [file(pdf(500, 'dm2'), 'dm.pdf')] })
    await sendMessage(s.F, { conversationId: s.guardian, body: 'guardian file', files: [file(pdf(600, 'g2'), 'g.pdf')] })
    await eraseSubject(s.c.id, s.F.id, { actorId: s.admin.id, reason: 'test erasure under the guard' })
    const names = (await s.owner.query('select name from chat_attachments where institution_id = $1', [s.c.id])).rows.map((r) => r.name)
    assert.deepEqual(names, ['g.pdf'])
  } finally {
    await s.owner.query('revoke update on chat_attachments from campusos_app')
    await s.owner.end()
  }
})

test('documents enabled but its chat migration not applied: 409 files_unavailable, not a 500 (NEW-1015)', async () => {
  const { sendMessage } = await api()
  const s = await school()
  // Put back what was there, so a later scope (learning, P2-39 d) stays for the tests after this one.
  const scope = (await s.owner.query(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'documents_files_scope'`)).rows[0]!.def
  try {
    // a hub that took chat 0.2.0 but left documents at 0.1.0: the old scope list
    await s.owner.query(`alter table documents_files drop constraint documents_files_scope, add constraint documents_files_scope check (scope in ('office','student_academic','signer')) not valid`)
    await assert.rejects(() => sendMessage(s.F, { conversationId: s.dm, body: 'file', files: [file(pdf())] }), (e) => code(e) === 'files_unavailable' && status(e) === 409)
    assert.ok((await sendMessage(s.F, { conversationId: s.dm, body: 'text still works' })).id)
  } finally {
    await s.owner.query(`alter table documents_files drop constraint documents_files_scope, add constraint documents_files_scope ${scope}`)
    await s.owner.end()
  }
})
