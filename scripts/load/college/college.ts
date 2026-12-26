import { generateKeyPairSync } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import pg from 'pg'
import { validateLoadEnvironment } from '../seed'

/**
 * A made-up college for measuring size and load: the SQL files beside this one, in name order.
 * Same guard as ../seed.ts: only a disposable `*_load` database named by both connections.
 *
 *   COLLEGE_STUDENTS  students (20000); everything else follows from it
 *   COLLEGE_MODULES   `all`, or a list such as `academic,attendance,fees`: files of other modules are left out
 *   COLLEGE_TODAY     the last day of the data (today)
 *   COLLEGE_FILES     only these files, comma separated (default all)
 */
const HERE = import.meta.dirname

export function settings(env: Record<string, string | undefined>) {
  const n = Number(env.COLLEGE_STUDENTS ?? 20000)
  if (!Number.isInteger(n) || n < 80 || n % 40 !== 0) throw new Error('COLLEGE_STUDENTS must be a multiple of 40, at least 80')
  const today = env.COLLEGE_TODAY ?? new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error('COLLEGE_TODAY must be a date')
  const modules = env.COLLEGE_MODULES ?? 'all'
  if (!/^[a-z,]+$/.test(modules)) throw new Error('COLLEGE_MODULES must be all or a list of module names')
  const part = (x: number, least: number) => Math.max(least, Math.round((x * n) / 20000))
  return {
    n, today, modules, slug: 'college', sections: n / 40, teachers: part(1200, 60), staff: part(800, 140), parents: n * 1.5,
    depts: part(40, 2), progs: part(50, 2), inst: `load_seed.uid('college', 1)`,
  }
}

/** `10-attendance.sql` belongs to attendance; `00-base.sql`, core and finish files always run. A file may need more than one module: `40-hostel+library.sql`. */
export function wanted(file: string, modules: string): boolean {
  const names = file.replace(/^\d+-|\.sql$/g, '').split('+')
  return modules === 'all' || ['base', 'core', 'finish'].includes(names[0]!) || names.every((m) => modules.split(',').includes(m))
}

export const fill = (sql: string, s: ReturnType<typeof settings>) =>
  sql.replace(/(?<!:):(n|today|modules|slug|sections|teachers|staff|parents|depts|progs|inst)\b/g, (_, k: keyof typeof s) => String(s[k]))

async function main() {
  validateLoadEnvironment({ ...process.env, LOAD_SCALE: 'smoke' })
  const s = settings(process.env)
  const only = process.env.COLLEGE_FILES?.split(',')
  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL, ssl: process.env.LOAD_TLS_CA ? { servername: 'postgres', ca: readFileSync(process.env.LOAD_TLS_CA, 'utf8') } : undefined })
  await client.connect()
  try {
    const { rows } = await client.query(`select to_regclass('load_seed.days') is not null as done`)
    if (rows[0].done && !only) throw new Error('The college is already here; drop and recreate the database to fill it again.')
    // Triggers off: a year of rows is written with its own dates, and 90-finish.sql rebuilds what triggers derive. verify.ts then checks every foreign key.
    await client.query("set time zone 'Asia/Kolkata'; set session_replication_role = replica; set work_mem = '256MB'; set max_parallel_workers_per_gather = 0; set synchronous_commit = off")
    // One throwaway signing key for every student's phone: the load scripts read the private half from this table and sign scans with it.
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    if (!only || !rows[0].done) await client.query('create schema if not exists load_seed; create table load_seed.device_key (public_key text not null, private_jwk jsonb not null)')
    await client.query('insert into load_seed.device_key select $1, $2 where not exists (select 1 from load_seed.device_key)', [pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), JSON.stringify(pair.privateKey.export({ format: 'jwk' }))])
    for (const file of readdirSync(HERE).filter((f) => f.endsWith('.sql') && !f.startsWith('load-')).sort()) {
      if (!wanted(file, s.modules) || (only && !only.includes(file))) continue
      const at = Date.now()
      const text = fill(readFileSync(join(HERE, file), 'utf8'), s)
      // A file may commit between its parts (long fills): then it names its own transactions.
      if (/^-- no transaction/m.test(text)) for (const part of text.split(/^-- next$/m)) await client.query(part)
      else await client.query(`begin;${text};commit`)
      process.stdout.write(`${JSON.stringify({ file, seconds: Math.round((Date.now() - at) / 100) / 10 })}\n`)
    }
  } finally {
    await client.end()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(join(HERE, 'college.ts'))) {
  main().catch((e: Error & { position?: string; where?: string; detail?: string }) => {
    process.stderr.write(`${e.message} ${e.detail ?? ''} ${e.where ?? ''} ${e.position ?? ''}\n`)
    process.exitCode = 1
  })
}
