/**
 * Do a day's ordinary work through the running product, as the people of the made-up college, and print what each action writes:
 * rows and bytes per table, beside the average width of the rows the SQL files made. A bulk fill is only as good as this comparison.
 *
 *   LOAD_URL=https://college.pixan.test LOAD_ADDRESS=127.0.0.1 node sample.mjs   (and the MIGRATION_DATABASE_URL of ../seed.ts)
 */
import { createHmac, createPrivateKey, randomUUID, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import https from 'node:https'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../../../packages/db/package.json', import.meta.url))
const pg = require('pg')
if (process.env.CONFIRM_LOAD_SEED !== 'CREATE_SYNTHETIC_LOAD' || !new URL(process.env.MIGRATION_DATABASE_URL).pathname.endsWith('_load')) throw new Error('only a disposable *_load database')
const db = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL, ssl: process.env.LOAD_TLS_CA ? { servername: 'postgres', ca: readFileSync(process.env.LOAD_TLS_CA, 'utf8') } : undefined })
await db.connect()
const q = async (text, params) => (await db.query(text, params)).rows
const base = new URL(process.env.LOAD_URL ?? 'https://college.pixan.test')

const call = (who, method, path, body) => new Promise((done, fail) => {
  const data = body && JSON.stringify(body)
  const req = https.request({ host: process.env.LOAD_ADDRESS ?? base.hostname, servername: base.hostname, port: base.port || 443, method, path: `/api/v1/modules${path}`, rejectUnauthorized: false,
    headers: { host: base.host, origin: base.origin, cookie: `__Secure-authjs.session-token=load-${who}`, ...(data && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) } }, (res) => {
    let text = ''
    res.on('data', (c) => (text += c)).on('end', () => (res.statusCode < 300 ? done(JSON.parse(text || 'null')) : fail(new Error(`${method} ${path} ${res.statusCode} ${text.slice(0, 300)}`))))
  })
  req.on('error', fail)
  req.end(data)
})

const tables = (await q(`select relname from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace and relname not in ('rate_limit_counters', 'sessions')`)).map((r) => r.relname)
const counts = async () => Object.fromEntries((await q(tables.map((t) => `select '${t}' t, count(*)::int n from "${t}"`).join(' union all '))).map((r) => [r.t, r.n]))
const width = async (t, fresh) => Number((await q(`select round(avg(pg_column_size(x.*))) w from (select * from "${t}" where xmin::text::bigint ${fresh ? '>=' : '<'} $1 limit 5000) x`, [mark]))[0].w)
let mark
const out = []
async function act(name, times, run) {
  mark = (await q('select pg_current_xact_id()::text::bigint as x'))[0].x
  const before = await counts()
  try { await run() } catch (e) { out.push(`${name},FAILED,,,,"${e.message.replaceAll('"', "'")}"`); return }
  const after = await counts()
  for (const t of tables) if (after[t] !== before[t]) out.push([name, t, (after[t] - before[t]) / times, await width(t, true), before[t] ? await width(t, false) : ''].join(','))
}

const [lesson] = await q(`select s.id slot, s.off_id, s.teacher, s.g, s.t from load_seed.slot s where s.t = 2 and s.dow = extract(isodow from now() at time zone 'Asia/Kolkata') and not exists (select 1 from academic_class_changes c where c.slot_id = s.id and c.on_date = (now() at time zone 'Asia/Kolkata')::date)
  and not exists (select 1 from attendance_sessions a where a.slot_id = s.id and a.closed_at is null) order by s.g, s.per limit 1`)
const pupils = await q('select i, id, (select id from attendance_devices d where d.user_id = s.id and status = $2) device from load_seed.stu s where g = $1 order by i', [lesson.g, 'active'])
const [{ private_jwk: jwk }] = await q('select private_jwk from load_seed.device_key')
const key = createPrivateKey({ key: jwk, format: 'jwk' })
const [{ inst, term }] = await q(`select load_seed.uid('college', 1) inst, load_seed.uid('term', 2) term`)
const teacher = `t${String(lesson.teacher).padStart(5, '0')}`
const student = (p) => `s${String(p.i).padStart(6, '0')}`
let session

await act('open a lesson', 1, async () => { session = await call(teacher, 'POST', '/attendance/sessions', { slotId: lesson.slot }) })
if (session) {
  const id = session.id ?? session.sessionId
  const [s] = await q('select token_secret, token_window_seconds w from attendance_sessions where id = $1', [id])
  await act('signed scan', 10, async () => {
    for (const p of pupils.slice(0, 10)) {
      const window = Math.floor(Date.now() / 1000 / s.w)
      const token = createHmac('sha256', s.token_secret).update(`${id}:${window}`).digest('base64url').slice(0, 12)
      const payload = Buffer.from(JSON.stringify({ version: 1, institutionId: inst, studentId: p.id, deviceId: p.device, qr: `${id}.${window}.${token}`, capturedAt: new Date().toISOString(), nonce: randomUUID(), latitude: 20.3 + lesson.g * 0.00001 + Math.random() * 0.0003, longitude: 85.8 + (lesson.g % 50) * 0.00002 + Math.random() * 0.0003, accuracyM: 12.34 }))
      await call(student(p), 'POST', '/attendance/scan/signed', { payload: payload.toString('base64url'), signature: sign('sha256', payload, key).toString('base64url') })
    }
  })
  await act('mark a student by hand', 5, async () => { for (const p of pupils.slice(10, 15)) await call(teacher, 'POST', '/attendance/override', { sessionId: id, studentId: p.id, reason: 'Phone not working, seen in class' }) })
  await act('close a lesson with 25 absent', 1, () => call(teacher, 'POST', '/attendance/sessions/close', { sessionId: id }))
}
let exam
await act('create a paper', 1, async () => { exam = await call(teacher, 'POST', '/examinations/exams', { offeringId: lesson.off_id, name: `Class test ${Date.now()}`, kind: 'quiz', maxMarks: 20, weightPercent: 1, scheduledAt: null, roomId: null }) })
if (exam) {
  await act('enter 40 marks', 40, () => call(teacher, 'POST', '/examinations/marks', { examId: exam.id, marks: pupils.map((p) => ({ studentId: p.id, obtained: 10 + (p.i % 10), wasObtained: null })) }))
  await act('publish marks of 40', 1, () => call(teacher, 'POST', '/examinations/exams/publish', { examId: exam.id }))
}
await act('fee receipt at the counter', 5, async () => { for (const p of pupils.slice(0, 5)) await call('o00006', 'POST', '/fees/payments', { studentId: p.id, termId: term, amount: '1000', method: 'upi', reference: String(Date.now()).padStart(12, '4').slice(-12), allowAdvance: true }) })
await act('notice to all students', 1, () => call('o00001', 'POST', '/notices/board', { title: 'Library hours', body: 'The library stays open until ten in the evening during the examinations. '.repeat(5), kind: 'circular', audienceRoles: ['student'], publish: true }))
process.stdout.write(`action,table,rows per action,bytes of a real row,bytes of a filled row\n${out.join('\n')}\n`)
await db.end()
