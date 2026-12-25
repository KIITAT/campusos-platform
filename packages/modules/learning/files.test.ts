import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient, portalOn } from './fixtures.test'

/** P2-39 d3: the teacher's file. The right people, within the space. */

after(cleanup)

const api = () => import('./api')
const refused = (status: number, code: string) => (e: { status?: number; code?: string }) => e.status === status && e.code === code
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const MB = 1024 * 1024
const PDF = 'application/pdf'
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const upload = (bytes: Buffer, name = 'sheet.pdf', type = PDF) => ({ name, type, size: bytes.length, base64: bytes.toString('base64') })
const pdf = (size = 64, mark = '') => { const b = Buffer.alloc(size, 0x20); b.write(`%PDF-1.4 ${mark}`); return b }
const seg = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body]
const photo = Buffer.from([0xff, 0xd8, ...seg(0xe1, [...Buffer.from('Exif\0\0GPSLatitude')]), ...seg(0xda, [1, 2, 3]), 9, 9, 0xff, 0xd9])

async function owner<T>(work: (c: Awaited<ReturnType<typeof ownerClient>>) => Promise<T>): Promise<T> {
  const c = await ownerClient()
  try {
    return await work(c)
  } finally {
    await c.end()
  }
}
const rows = (text: string, values: unknown[] = []) => owner(async (c) => (await c.query(text, values)).rows)

type Room = Awaited<ReturnType<typeof classroom>>
/** `documents` and the parent portal on, the switch on and 100 MB of space. */
async function room(settings: { teacher?: boolean; quota?: number; documents?: boolean; none?: boolean } = {}) {
  const r = await classroom()
  await portalOn(r.id)
  await owner(async (c) => {
    await c.query(`insert into institution_modules (institution_id, module_id, enabled) values ($1, 'documents', $2)`, [r.id, settings.documents ?? true])
    if (!settings.none) await c.query('insert into learn_settings (institution_id, teacher_files, file_quota_mb) values ($1, $2, $3)', [r.id, settings.teacher ?? true, settings.quota ?? 100])
  })
  return r
}
async function homework(r: Room, over: Record<string, unknown> = {}) {
  const { createPost } = await api()
  return (await createPost(r.actor('teacher'), { target: `offering:${r.offering}`, kind: 'homework', title: 'Sums', body: 'Page 4', forDate: day(0), dueAt: `${day(1)}T17:00`, timeZone: 'UTC', ...over })).id
}
const operator = (r: Room) => ({ ...r.actor('admin'), role: 'super_admin' as const })
const stored = async (r: Room) => Number((await rows(`select coalesce(sum(octet_length(body)), 0)::bigint as n from documents_files where institution_id = $1`, [r.id]))[0]!.n)
/** A file of `size` bytes already there, removed or not: it takes space until the clean-up. */
async function occupy(r: Room, postId: string, size: number, mark: string) {
  const body = pdf(size, mark)
  const sha = createHash('sha256').update(body).digest('hex')
  await owner(async (c) => {
    const doc = (await c.query(`insert into documents_files (institution_id, subject_user_id, kind, scope, title, media_type, body, sha256)
      values ($1, $2, 'attachment', 'learning', 'old.pdf', $3, $4, $5) returning id`, [r.id, r.people.teacher.id, PDF, body, sha])).rows[0]!.id
    await c.query(`insert into learn_files (institution_id, post_id, document_id, name, media_type, size_bytes, sha256, removed_at) values ($1, $2, $3, 'old.pdf', $4, $5, $6, now())`,
      [r.id, postId, doc, PDF, size, sha])
  })
}

test('the class and its guardian download the worksheet; everyone else gets the same 404', async () => {
  const { addFile, openFile, postView } = await api()
  const r = await room()
  const postId = await homework(r)
  const bytes = pdf(200)
  const { id, notice } = await addFile(r.actor('teacher'), { postId, file: upload(bytes) })
  assert.equal(notice, 'File added.')
  for (const who of ['teacher', 'student', 'classmate', 'parent', 'admin', 'classTeacher', 'head'] as const) {
    const res = await openFile(r.actor(who), id)
    assert.deepEqual([res.status, Buffer.from(await res.arrayBuffer()).equals(bytes)], [200, true], who)
    assert.deepEqual((await postView(r.actor(who), postId)).file, { fileId: id, name: 'sheet.pdf', size: 200 }, who)
  }
  const { authDb, users } = await import('@campusos/db')
  const [outsider] = await authDb.insert(users).values({ institutionId: r.id, role: 'student', email: `out@${r.slug}.test` }).returning()
  const same = { message: 'No such file.' }
  for (const actor of [{ ...outsider!, institutionId: r.id }, r.actor('unverified'), r.actor('otherHead'), r.actor('stranger'), r.actor('accounts')]) {
    await assert.rejects(openFile(actor, id), (e: { status?: number; code?: string; message?: string }) => refused(404, 'no_such_file')(e) && e.message === same.message)
  }
  for (const unknown of [randomUUID(), 'not-an-id']) await assert.rejects(openFile(r.actor('teacher'), unknown), { code: 'no_such_file', ...same })
  const elsewhere = await room()
  await assert.rejects(openFile(elsewhere.actor('admin'), id), refused(404, 'no_such_file'))
})

test('the download cannot run in the browser', async () => {
  const { addFile, openFile } = await api()
  const r = await room()
  const { id } = await addFile(r.actor('teacher'), { postId: await homework(r), file: upload(pdf()) })
  const headers = (await openFile(r.actor('student'), id)).headers
  assert.match(headers.get('content-disposition')!, /^attachment; /)
  assert.deepEqual([headers.get('x-content-type-options'), headers.get('content-security-policy'), headers.get('cache-control')], ['nosniff', 'sandbox', 'private, no-store'])
})

test('a name cannot make it a web page', async () => {
  const { fileName, addFile, postView } = await api()
  const r = await room()
  const postId = await homework(r)
  await addFile(r.actor('teacher'), { postId, file: upload(pdf(), 'work.html') })
  assert.equal((await postView(r.actor('teacher'), postId)).file!.name, 'work.html.pdf')
  assert.equal(fileName('a\u202Efdp.exe', PDF), 'afdp.exe.pdf')
  assert.equal(fileName('\u0007 ', 'image/jpeg'), 'file.jpg')
  assert.equal(fileName('.pdf', PDF), '.pdf.pdf')
  assert.equal(fileName('Photo.JPEG', 'image/jpeg'), 'Photo.jpeg')
  assert.equal(fileName(`${'x'.repeat(300)}.docx`, DOCX), `${'x'.repeat(130)}.docx`)
})

test('two uploads at once cannot pass the space together', async () => {
  const { addFile } = await api()
  const r = await room()
  const [a, b, old] = [await homework(r), await homework(r), await homework(r)]
  for (let i = 0; i < 10; i++) await occupy(r, old, (i < 9 ? 10 : 5) * MB, String(i))
  const both = await Promise.allSettled([a, b].map((postId) => addFile(r.actor('teacher'), { postId, file: upload(pdf(4 * MB, postId)) })))
  assert.deepEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected'])
  const lost = both.find((x) => x.status === 'rejected') as PromiseRejectedResult
  assert.ok(refused(409, 'quota_full')(lost.reason), String(lost.reason))
  assert.equal(await stored(r), 99 * MB)
})

test('a photo is stored without its place; size and hash are those of the stored bytes', async () => {
  const { addFile, openFile } = await api()
  const r = await room()
  const { id } = await addFile(r.actor('teacher'), { postId: await homework(r), file: upload(photo, 'board.jpg', 'image/jpeg') })
  const bytes = Buffer.from(await (await openFile(r.actor('student'), id)).arrayBuffer())
  assert.ok(!bytes.includes('GPSLatitude') && bytes.length < photo.length)
  const [row] = await rows('select size_bytes, sha256 from learn_files where id = $1', [id])
  assert.deepEqual([row!.size_bytes, row!.sha256], [bytes.length, createHash('sha256').update(bytes).digest('hex')])
})

test('what is not one of the six types, damaged or not what it says is refused', async () => {
  const { addFile } = await api()
  const r = await room()
  const postId = await homework(r)
  const add = (file: unknown) => addFile(r.actor('teacher'), { postId, file })
  await assert.rejects(add(upload(Buffer.from('words'), 'a.txt', 'text/plain')), refused(400, 'wrong_type'))
  await assert.rejects(add(upload(Buffer.from('not a zip'), 'a.docx', DOCX)), refused(400, 'wrong_type'))
  await assert.rejects(add(upload(photo.subarray(0, 8), 'a.jpg', 'image/jpeg')), refused(400, 'wrong_type'))
  await assert.rejects(add(upload(pdf(10 * MB + 1))), refused(400, 'too_large'))
  await assert.rejects(add(undefined), refused(400, 'no_file'))
  assert.equal(await stored(r), 0)
  await add(upload(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]), 'a.docx', DOCX))
})

test('off means off', async () => {
  const { addFile } = await api()
  for (const settings of [{ none: true }, { quota: 0 }, { teacher: false }, { documents: false }]) {
    const r = await room(settings)
    await assert.rejects(addFile(r.actor('teacher'), { postId: await homework(r), file: upload(pdf()) }), refused(409, 'files_off'), JSON.stringify(settings))
    assert.equal(await stored(r), 0)
  }
})

test('who may add and remove', async () => {
  const { addFile, removeFile, withdrawPost } = await api()
  const r = await room()
  const postId = await homework(r)
  const file = upload(pdf())
  await assert.rejects(addFile(r.actor('stranger'), { postId, file }), refused(403, 'not_your_class'))
  await assert.rejects(addFile(operator(r), { postId, file }), refused(403, 'operator_no_files'))
  const { id } = await addFile(r.actor('teacher'), { postId, file })
  await assert.rejects(addFile(r.actor('teacher'), { postId, file: upload(pdf(80)) }), refused(409, 'one_file'))
  await assert.rejects(removeFile(r.actor('stranger'), { fileId: id }), refused(403, 'not_your_class'))
  await assert.rejects(removeFile(r.actor('teacher'), { fileId: randomUUID() }), refused(404, 'no_such_file'))
  await withdrawPost(r.actor('teacher'), { postId, reason: 'Set by mistake' })
  await assert.rejects(addFile(r.actor('teacher'), { postId, file }), refused(409, 'withdrawn'))
  await removeFile(r.actor('teacher'), { fileId: id })
})

test('a withdrawn post keeps its file from the class, also from a pupil who handed in', async () => {
  const { addFile, openFile, postView, handIn, withdrawPost } = await api()
  const r = await room()
  const postId = await homework(r, { accepts: 'text' })
  const { id } = await addFile(r.actor('teacher'), { postId, file: upload(pdf()) })
  await handIn(r.actor('student'), { postId, body: 'My answer' })
  await withdrawPost(r.actor('teacher'), { postId, reason: 'Wrong sheet' })
  for (const who of ['student', 'classmate', 'parent'] as const) await assert.rejects(openFile(r.actor(who), id), refused(410, 'post_withdrawn'), who)
  for (const who of ['student', 'parent'] as const) assert.equal((await postView(r.actor(who), postId)).file, null, who)
  assert.equal((await openFile(r.actor('teacher'), id)).status, 200)
  assert.equal((await postView(r.actor('teacher'), postId)).file!.fileId, id)
})

test('the same key stores once', async () => {
  const { addFile } = await api()
  const r = await room()
  const input = { postId: await homework(r), file: upload(pdf()) }
  const actor = { ...r.actor('teacher'), idempotencyKey: `file-${randomUUID()}` }
  const [first, second] = [await addFile(actor, input), await addFile(actor, input)]
  assert.equal(first.id, second.id)
  assert.equal((await rows('select count(*)::int as n from learn_files where institution_id = $1', [r.id]))[0]!.n, 1)
})

test('an administrator cannot give space, the operator can', async () => {
  const { saveSpace, saveSwitches, settingsView, addFile } = await api()
  const r = await room({ none: true })
  await assert.rejects(saveSwitches(r.actor('admin'), { teacherFiles: 'on' }), refused(409, 'files_off'))
  await assert.rejects(saveSpace(r.actor('admin'), { quotaMb: '2048', backups: 'yes' }), refused(403, 'forbidden'))
  await assert.rejects(saveSpace(operator(r), { quotaMb: '2048', backups: 'no' }), refused(400, 'backups_first'))
  for (const quotaMb of ['99', '51201', '-1']) await assert.rejects(saveSpace(operator(r), { quotaMb, backups: 'yes' }))
  await saveSpace(operator(r), { quotaMb: '2048', backups: 'yes' })
  await assert.rejects(saveSwitches(r.actor('teacher'), { teacherFiles: 'on' }), refused(403, 'forbidden'))
  await saveSwitches(r.actor('admin'), { teacherFiles: 'on' })
  await addFile(r.actor('teacher'), { postId: await homework(r), file: upload(pdf(100)) })
  const view = await settingsView(r.actor('admin'))
  assert.deepEqual([view.documentsOn, view.teacherFiles, view.quotaMb, view.usedBytes, view.count], [true, true, 2048, 100, 1])
  assert.deepEqual(view.largest.map((f) => [f.name, f.size, f.className.startsWith('C1 Course')]), [['sheet.pdf', 100, true]])
  await assert.rejects(settingsView(r.actor('teacher')), refused(403, 'forbidden'))
  // Less space than is used is accepted: nothing is deleted, nothing new is taken.
  await saveSpace(operator(r), { quotaMb: 0, backups: 'no' })
  await assert.rejects(addFile(r.actor('teacher'), { postId: await homework(r), file: upload(pdf()) }), refused(409, 'files_off'))
  assert.equal(await stored(r), 100)
  const trail = await rows(`select detail from audit_log where institution_id = $1 and action = 'learning.files_settings' order by at, id`, [r.id])
  assert.equal(trail.length, 3)
})

test('a removed file is gone at once and its space after the clean-up', async () => {
  const { addFile, removeFile, openFile, postView, settingsView } = await api()
  const r = await room()
  const postId = await homework(r)
  const { id } = await addFile(r.actor('teacher'), { postId, file: upload(pdf(300)) })
  assert.equal((await removeFile(r.actor('teacher'), { fileId: id })).notice, "File removed. Its space is free after tonight's clean-up.")
  for (const who of ['teacher', 'student'] as const) await assert.rejects(openFile(r.actor(who), id), refused(410, 'file_gone'), who)
  assert.equal((await postView(r.actor('teacher'), postId)).file, null)
  assert.equal((await settingsView(r.actor('admin'))).usedBytes, 300)
  await rows('select dpdp_retention.purge_learning_files($1)', [r.id])
  assert.equal((await settingsView(r.actor('admin'))).usedBytes, 0)
  await assert.rejects(openFile(r.actor('student'), id), refused(410, 'file_gone'))
})

test('the trail holds no file name', async () => {
  const { addFile, removeFile } = await api()
  const r = await room()
  const { id } = await addFile(r.actor('teacher'), { postId: await homework(r), file: upload(pdf(), 'Asha-report.pdf') })
  await removeFile(r.actor('teacher'), { fileId: id })
  const trail = await rows(`select action, reason, detail from audit_log where institution_id = $1 and entity = 'learn_files' order by at, id`, [r.id])
  assert.deepEqual(trail.map((t) => t.action), ['learning.file_added', 'learning.file_removed'])
  assert.ok(!JSON.stringify(trail).includes('Asha'))
})
