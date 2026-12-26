// Really fills a second year for the largest tables of a filled college, to test the growth that is otherwise calculated.
//   node second-year.mjs   (MIGRATION_DATABASE_URL to a *_load database; run it once)
// Every row of the first year is written again 364 days later with new ids. The inbox keeps one year: month by month the new rows come and the old ones go, then a vacuum, as in daily use.
// Not real: the hashes of the audit trail are other random bytes, so the seals of the second year do not verify. Sizes are not touched by that.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
const pg = createRequire(join(import.meta.dirname, '../../../packages/db/package.json'))('pg')
const url = process.env.MIGRATION_DATABASE_URL
if (!/_load$/.test(new URL(url).pathname) || process.env.CONFIRM_LOAD_SEED !== 'CREATE_SYNTHETIC_LOAD') throw new Error('Only for a disposable *_load database.')
const TABLES = ['attendance_sessions', 'attendance_records', 'exams', 'exam_marks', 'exam_marks_history', 'quiz_quizzes', 'quiz_attempts', 'quiz_responses', 'finance_journal_entries', 'finance_journal_lines', 'hostel_check_ins', 'audit_log', 'audit_chain']
const c = new pg.Client({ connectionString: url, ssl: process.env.LOAD_TLS_CA ? { servername: 'postgres', ca: readFileSync(process.env.LOAD_TLS_CA, 'utf8') } : undefined })
await c.connect()
const q = async (s, v) => (await c.query(s, v)).rows
await c.query("set session_replication_role = replica; set work_mem = '256MB'; set synchronous_commit = off; set time zone 'Asia/Kolkata'")
const there = (await q('select relname from pg_class where relnamespace = $1::regnamespace and relkind = $2', ['public', 'r'])).map((r) => r.relname), T = TABLES.filter((t) => there.includes(t))
if ((await q("select to_regclass('load_seed.second_year') is not null as done"))[0].done) throw new Error('The second year is already here.')
await c.query('create table load_seed.second_year (at timestamptz default now())')
const size = async () => Object.fromEntries((await q(`select relname, pg_total_relation_size(oid)::float8 as b from pg_class where relname = any($1) and relnamespace = 'public'::regnamespace`, [[...T, 'notifications']])).map((r) => [r.relname, r.b]))
const before = await size()
const cols = async (t) => {
  const uniq = new Set((await q(`select distinct a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = $1::regclass and i.indisunique`, [t])).map((r) => r.attname))
  const ref = Object.fromEntries((await q(`select a.attname, f.confrelid::regclass::text as to from pg_constraint f join pg_attribute a on a.attrelid = f.conrelid and a.attnum = any(f.conkey) where f.conrelid = $1::regclass and f.contype = 'f' and a.attname <> 'institution_id'`, [t])).map((r) => [r.attname, r.to]))
  const list = await q(`select column_name n, data_type d from information_schema.columns where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position`, [t])
  return list.map(({ n, d }) => {
    const v = `x."${n}"`
    if (d === 'uuid' && (T.includes(ref[n]) || (!ref[n] && uniq.has(n) && n !== 'institution_id'))) return [n, `md5(${v}::text || 'second')::uuid`]
    if (d.startsWith('timestamp')) return [n, `${v} + interval '364 days'`]
    if (d === 'date') return [n, `${v} + 364`]
    if (d === 'bytea' && t === 'audit_chain') return [n, `sha256(${v})`]
    if (uniq.has(n) && ['bigint', 'integer'].includes(d) && ['seq', 'number', 'entry_no', 'entry_number'].includes(n)) return [n, `${v} + (select max("${n}") from "${t}")`]
    if (uniq.has(n) && d === 'text' && !ref[n]) return [n, `${v} || '-2'`]
    return [n, v]
  })
}
for (const t of T) {
  const l = await cols(t), at = Date.now()
  const r = await c.query(`insert into "${t}" (${l.map((x) => `"${x[0]}"`)}) select ${l.map((x) => x[1])} from "${t}" x`)
  console.error(`${t}: ${r.rowCount} rows, ${Math.round((Date.now() - at) / 1000)} s`)
}
const l = await cols('notifications'), months = await q(`select g::date::text as a, (g + interval '1 month')::date::text as b from generate_series((select date_trunc('month', min(created_at)) from notifications), (select max(created_at) from notifications), interval '1 month') g`)
for (const { a, b } of months) {
  await c.query(`insert into notifications (${l.map((x) => `"${x[0]}"`)}) select ${l.map((x) => x[1])} from notifications x where created_at >= $1 and created_at < $2`, [a, b])
  await c.query('delete from notifications where created_at >= $1 and created_at < $2', [a, b])
  await c.query('vacuum notifications'); console.error(`inbox ${a}: one month in, one month out`)
}
await c.query('vacuum analyze')
const after = await size()
console.log('table,bytes_after_one_year,bytes_after_two_years,factor'); for (const t of [...T, 'notifications']) console.log([t, before[t], after[t], (after[t] / before[t]).toFixed(3)].join(','))
await c.end()
