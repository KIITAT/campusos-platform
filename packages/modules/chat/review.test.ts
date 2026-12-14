import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { academy, cleanup, college, ownerClient } from './fixtures.test'

after(cleanup)

/**
 * P2-28b: an administrator sets retention, reviews the conversations that carry a student or a parent, and exports one
 * (decisions 1955, 1956). Staff-only conversations are never reviewable.
 */

const api = () => import('./api')
const code = (e: unknown) => (e as { code?: string }).code
const status = (e: unknown) => (e as { status?: number }).status

/** admin 0, faculty F 1 and G 2, student S 3, parent P 4; a guardian conversation P-F and a staff DM F-G. */
async function school() {
  const { createConversation } = await api()
  const c = await college()
  const owner = await ownerClient()
  await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(3).id, parent: c.actor(4).id })
  const guardian = await createConversation(c.actor(4), { kind: 'guardian', studentId: c.actor(3).id, staffId: c.actor(1).id })
  const dm = await createConversation(c.actor(1), { kind: 'dm', userId: c.actor(2).id })
  return { c, owner, guardian: guardian.id, dm: dm.id, admin: c.actor(0), F: c.actor(1), G: c.actor(2), S: c.actor(3), P: c.actor(4) }
}

const reads = (owner: Awaited<ReturnType<typeof ownerClient>>, inst: string) =>
  owner.query(`select kind, entity_id, subject_id, purpose, reader_id from sensitive_reads where institution_id = $1 and module_id = 'chat'`, [inst]).then((r) => r.rows)
const audits = (owner: Awaited<ReturnType<typeof ownerClient>>, inst: string, action: string) =>
  owner.query(`select entity_id, detail from audit_log where institution_id = $1 and module_id = 'chat' and action = $2`, [inst, action]).then((r) => r.rows)

test('a faculty member cannot open the review', async () => {
  const { reviewList, reviewMessages, exportConversation, getSettings, setSettings } = await api()
  const s = await school()
  try {
    await assert.rejects(() => reviewList(s.F, {}), (e) => status(e) === 403)
    await assert.rejects(() => reviewMessages(s.F, { conversation: s.guardian }), (e) => status(e) === 403)
    await assert.rejects(() => exportConversation(s.F, { conversation: s.guardian }), (e) => status(e) === 403)
    await assert.rejects(() => getSettings(s.F), (e) => status(e) === 403)
    await assert.rejects(() => setSettings(s.F, { retentionDays: 90 }), (e) => status(e) === 403)
    await assert.rejects(() => reviewList(s.P, {}), (e) => status(e) === 403)
  } finally { await s.owner.end() }
})

test('opening a conversation for review logs one sensitive read', async () => {
  const { sendMessage, deleteMessage, editMessage, reviewMessages, reviewList } = await api()
  const s = await school()
  try {
    const first = await sendMessage(s.P, { conversationId: s.guardian, body: 'Please call me about the exam' })
    const second = await sendMessage(s.F, { conversationId: s.guardian, body: 'Will do, in the evening' })
    await editMessage(s.F, { messageId: second.id, body: 'Will do, tomorrow' })
    await deleteMessage(s.P, { messageId: first.id })
    const list = await reviewList(s.admin, {})
    const row = list.rows.find((r) => r.id === s.guardian)!
    assert.equal(row.messages, 2)
    assert.equal(row.studentName, 'User 3')
    assert.equal(list.rows.some((r) => r.id === s.dm), false, 'the staff DM is not on the list')
    assert.deepEqual(await reads(s.owner, s.c.id), [], 'listing names and counts only, and logs nothing')
    const opened = await reviewMessages(s.admin, { conversation: s.guardian })
    assert.deepEqual(opened.messages.map((m) => m.body), ['Please call me about the exam', 'Will do, tomorrow'], 'a deleted message keeps its text for the reviewer')
    assert.equal(opened.messages[0]!.deleted, true)
    assert.equal(opened.messages[1]!.history[0]!.body, 'Will do, in the evening')
    await reviewMessages(s.admin, { conversation: s.guardian })
    const log = await reads(s.owner, s.c.id)
    assert.equal(log.length, 1, 'once per conversation per reviewer per day')
    assert.deepEqual({ kind: log[0]!.kind, purpose: log[0]!.purpose, subject: log[0]!.subject_id, entity: log[0]!.entity_id }, { kind: 'chat.conversation', purpose: 'Safeguarding review', subject: s.S.id, entity: s.guardian })
    const reviewed = await audits(s.owner, s.c.id, 'chat.reviewed')
    assert.equal(reviewed.length, 1)
    assert.ok(!JSON.stringify(reviewed).includes('Please call'), 'the audit row carries no message text')
    // a day later it logs again
    await s.owner.query('begin')
    await s.owner.query('set local session_replication_role = replica')
    await s.owner.query(`update audit_log set at = at - interval '2 days' where institution_id = $1 and action = 'chat.reviewed'`, [s.c.id])
    await s.owner.query('commit')
    await reviewMessages(s.admin, { conversation: s.guardian })
    assert.equal((await reads(s.owner, s.c.id)).length, 2)
  } finally { await s.owner.end() }
})

test('staff-only conversations are not reviewable or exportable', async () => {
  const { sendMessage, reviewMessages, exportConversation } = await api()
  const s = await school()
  try {
    await sendMessage(s.F, { conversationId: s.dm, body: 'a private staff matter' })
    await assert.rejects(() => reviewMessages(s.admin, { conversation: s.dm }), (e) => status(e) === 404 && code(e) === 'not_found')
    await assert.rejects(() => exportConversation(s.admin, { conversation: s.dm }), (e) => status(e) === 404)
    assert.deepEqual(await reads(s.owner, s.c.id), [])
  } finally { await s.owner.end() }
})

test('export neutralises formula cells', async () => {
  const { sendMessage, exportConversation } = await api()
  const s = await school()
  try {
    await sendMessage(s.P, { conversationId: s.guardian, body: '=HYPERLINK("http://evil.test","click")' })
    await sendMessage(s.F, { conversationId: s.guardian, body: 'plain, with a comma' })
    const res = await exportConversation(s.admin, { conversation: s.guardian })
    assert.match(res.headers.get('content-type') ?? '', /^text\/csv/)
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment; filename="chat-/)
    const text = await res.text()
    const lines = text.trim().split('\r\n')
    assert.equal(lines[0], 'sent_at,author,role,thread,body,edited,deleted')
    assert.ok(lines[1]!.includes(`"'=HYPERLINK(""http://evil.test"",""click"")"`), lines[1])
    assert.ok(lines[2]!.includes('"plain, with a comma"'))
    assert.ok(!lines.some((l) => /,=HYPERLINK/.test(l)), 'no cell starts with a bare equals sign')
    const exported = await audits(s.owner, s.c.id, 'chat.exported')
    assert.equal(exported.length, 1)
    assert.deepEqual(exported[0]!.detail, { rows: 2 })
  } finally { await s.owner.end() }
})

test('retention is set by an administrator, within 30 to 3650 days, and audited', async () => {
  const { getSettings, setSettings } = await api()
  const s = await school()
  try {
    assert.equal((await getSettings(s.admin)).retentionDays, 365)
    await assert.rejects(() => setSettings(s.admin, { retentionDays: 29 }))
    await assert.rejects(() => setSettings(s.admin, { retentionDays: 3651 }))
    await setSettings(s.admin, { retentionDays: 90 })
    assert.equal((await getSettings(s.admin)).retentionDays, 90)
    const rows = await audits(s.owner, s.c.id, 'chat.settings-changed')
    assert.deepEqual(rows.map((r) => r.detail), [{ from: 365, to: 90 }])
    await setSettings(s.admin, { retentionDays: 90 })
    assert.equal((await audits(s.owner, s.c.id, 'chat.settings-changed')).length, 1, 'an unchanged value is not a change')
  } finally { await s.owner.end() }
})

test('a reviewer downloads a safeguarded conversation file and it is logged', async () => {
  const { authDb, institutionModules } = await import('@campusos/db')
  const { sendMessage, listMessages, downloadAttachment, reviewMessages } = await api()
  const s = await school()
  try {
    await authDb.insert(institutionModules).values({ institutionId: s.c.id, moduleId: 'documents', enabled: true })
    const bytes = Buffer.from('%PDF-1.4 review me')
    await sendMessage(s.P, { conversationId: s.guardian, body: 'her report', files: [{ name: 'report.pdf', type: 'application/pdf', size: bytes.length, base64: bytes.toString('base64') }] })
    const id = (await listMessages(s.F, { conversationId: s.guardian })).messages[0]!.attachments[0]!.id
    assert.deepEqual(Buffer.from(await (await downloadAttachment(s.admin, { id })).arrayBuffer()), bytes)
    assert.equal((await reads(s.owner, s.c.id)).length, 1, 'the download opened the conversation for review, and logged it')
    const opened = await reviewMessages(s.admin, { conversation: s.guardian })
    assert.equal(opened.messages[0]!.attachments[0]!.id, id)
    assert.equal((await reads(s.owner, s.c.id)).length, 1, 'still one read within the day')
    // a staff-only conversation's file is never open to the administrator
    const dm = await sendMessage(s.F, { conversationId: s.dm, body: 'staff file', files: [{ name: 's.pdf', type: 'application/pdf', size: bytes.length, base64: bytes.toString('base64') }] })
    void dm
    const sid = (await listMessages(s.G, { conversationId: s.dm })).messages[0]!.attachments[0]!.id
    await assert.rejects(() => downloadAttachment(s.admin, { id: sid }), (e) => status(e) === 404)
  } finally { await s.owner.end() }
})

test('the export opens in Excel (BOM) and says when it stops short (NEW-1012)', async () => {
  const { sendMessage, exportConversation } = await api()
  const s = await school()
  try {
    for (const body of ['नमस्ते', 'two', 'three']) await sendMessage(s.P, { conversationId: s.guardian, body })
    const raw = Buffer.from(await (await exportConversation(s.admin, { conversation: s.guardian })).arrayBuffer())
    assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'a UTF-8 byte order mark leads the file')
    const full = raw.toString('utf8')
    assert.ok(!full.includes('stopped at'), 'a complete export carries no notice')
    const cut = await (await exportConversation(s.admin, { conversation: s.guardian }, 2)).text()
    const lines = cut.trim().split('\r\n')
    assert.equal(lines.length, 1 + 2 + 1, 'header, two messages, one notice row')
    assert.match(lines[3]!, /stopped at 2 messages/)
    const rows = await audits(s.owner, s.c.id, 'chat.exported')
    assert.deepEqual(rows.map((r) => r.detail).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [{ rows: 2, truncated: true }, { rows: 3 }])
  } finally { await s.owner.end() }
})

test('the review page keeps its messages out of the generic list export (NEW-1011)', async () => {
  const { pages } = await import('./pages')
  const review = pages.find((p) => p.path === '/review')!
  const tables = review.sections({ opened: { id: 'x', student: 'a', people: 'b' }, conversations: [], messages: [] }).filter((x) => x.kind === 'table')
  const messages = tables.find((t) => t.kind === 'table' && t.rows === 'messages')
  assert.ok(messages && messages.kind === 'table' && messages.noExport === true, 'the generic export would bypass the chat export audit and rate limit')
})
