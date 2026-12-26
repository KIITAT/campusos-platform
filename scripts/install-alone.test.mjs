import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { URL } from 'node:url'

// The module suites spawned below end as their `pnpm test` does (TESTSPEED).
const POOL_EXIT = new URL('./test-pool-exit.mjs', import.meta.url).href

/**
 * Every module installs on a fresh database holding core and its declared
 * dependencies -- and nothing else.
 *
 * CI's own migration step applies every module at once, so a module that
 * silently leans on something only an *undeclared* module provides passes
 * there and fails at an institution that does not install that module. That is
 * exactly what DATA-03 was: finance needs the btree_gist extension, which only
 * academic created, so a company installing finance and hr without academic
 * could not install at all.
 *
 * Through the driver, not psql, so it runs wherever the tests do.
 */

const ROOT = resolve(import.meta.dirname, '..')
const MODULES = join(ROOT, 'packages', 'modules')
const require = createRequire(join(ROOT, 'packages', 'db', 'package.json'))
const pg = require('pg')
const { drizzle } = require('drizzle-orm/node-postgres')
const { migrate } = require('drizzle-orm/node-postgres/migrator')

const url = process.env.MIGRATION_DATABASE_URL
const at = (name) => {
  const u = new URL(url)
  u.pathname = `/${name}`
  return u.toString()
}
const base = decodeURIComponent(new URL(url).pathname.slice(1))
const CORE = `${base}_alone_core`

const dependsOn = (id) => {
  const match = readFileSync(join(MODULES, id, 'manifest.ts'), 'utf8').match(/dependsOn:\s*\[([^\]]*)\]/)
  return match ? [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []
}
/** The module and everything it declares, dependencies first. */
const closure = (id, out = []) => {
  for (const d of dependsOn(id)) closure(d, out)
  if (!out.includes(id)) out.push(id)
  return out
}
const modules = readdirSync(MODULES).filter((d) => existsSync(join(MODULES, d, 'package.json'))).sort()

async function withClient(connectionString, fn) {
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}
const admin = (fn) => withClient(at('postgres'), fn)

before(async () => {
  if (!url) return
  await admin(async (c) => {
    await c.query(`drop database if exists "${CORE}"`)
    await c.query(`create database "${CORE}"`)
  })
  await withClient(at(CORE), (c) =>
    migrate(drizzle(c), { migrationsFolder: join(ROOT, 'packages', 'db', 'migrations') }),
  )
})

after(async () => {
  if (!url) return
  await admin((c) => c.query(`drop database if exists "${CORE}"`))
})

test('every module installs on core plus only its declared dependencies (DATA-03)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  const failures = []
  for (const [n, id] of modules.entries()) {
    const name = `${base}_alone_${n}`
    await admin(async (c) => {
      await c.query(`drop database if exists "${name}"`)
      await c.query(`create database "${name}" template "${CORE}"`)
    })
    try {
      await withClient(at(name), async (c) => {
        for (const m of closure(id)) {
          const dir = join(MODULES, m, 'migrations')
          if (!existsSync(dir)) continue
          for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
            try {
              await c.query(readFileSync(join(dir, file), 'utf8').replaceAll('--> statement-breakpoint', ''))
            } catch (e) {
              failures.push(`${id} [${closure(id).join(' > ')}] at ${m}/${file}: ${e.message}`)
              return
            }
          }
        }
      })
    } finally {
      await admin((c) => c.query(`drop database if exists "${name}"`))
    }
  }
  assert.deepEqual(failures, [])
})

test('payments 0000 refuses a half-made or finance-less database, and rolls back completely', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  const name = `${base}_payments_rollback`
  await admin((c) => c.query(`create database "${name}" template "${CORE}"`))
  try {
    await withClient(at(name), async (c) => {
      const migration = readFileSync(join(MODULES, 'payments', 'migrations', '0000_payments.sql'), 'utf8')
      const rollback = migration.match(/^-- Rollback[^\n]*\n((?:-- {2,}[^\n]*\n)+)/m)?.[1]
      assert.ok(rollback, 'the migration documents its rollback SQL')
      await assert.rejects(c.query(migration), /finance module must be installed first/)
      const finance = join(MODULES, 'finance', 'migrations')
      for (const file of readdirSync(finance).filter((f) => f.endsWith('.sql')).sort()) {
        await c.query(readFileSync(join(finance, file), 'utf8'))
      }
      await c.query('create table public.payments_attempts (id uuid primary key)')
      await assert.rejects(c.query(migration), /the payments tables already exist/)
      await c.query('drop table public.payments_attempts')
      const catalog = async () => (await c.query(`
        select 'relation' as kind, nspname, relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where nspname = 'public'
        union all
        select 'function', nspname, proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where nspname in ('public', 'dpdp_subject')
        order by kind, nspname, name`)).rows
      const before = await catalog()
      await c.query(migration)
      await c.query(rollback.replace(/^--\s{2,}/gm, ''))
      assert.deepEqual(await catalog(), before)
      await c.query(migration)
    })
  } finally {
    await admin((c) => c.query(`drop database "${name}"`))
  }
})

test('POS 0000 rolls back completely and can be reapplied on a fresh database', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async (t) => {
  const name = `${base}_pos_rollback`
  await admin((c) => c.query(`create database "${name}" template "${CORE}"`))
  try {
    await withClient(at(name), async (c) => {
      const finance = join(MODULES, 'finance', 'migrations')
      for (const file of readdirSync(finance).filter((f) => f.endsWith('.sql')).sort()) {
        await c.query(readFileSync(join(finance, file), 'utf8'))
      }
      await c.query(`
        grant select, insert, update, delete on all tables in schema public to campusos_app;
        grant usage, select on all sequences in schema public to campusos_app;
      `)
      const migration = readFileSync(join(MODULES, 'pos', 'migrations', '0000_restaurant_pos.sql'), 'utf8')
      const rollback = migration.match(/^-- Rollback[^\n]*\n((?:-- {2,}[^\n]*\n)+)/m)?.[1]
      assert.ok(rollback, 'the migration documents its rollback SQL')

      await t.test('pre-flight refuses a database with only one existing POS table', async () => {
        await c.query('create table public.pos_tables (id uuid primary key)')
        try {
          await assert.rejects(c.query(migration), /the pos tables already exist/)
        } finally {
          await c.query('drop table public.pos_tables')
        }
      })

      const catalog = async () => (await c.query(`
        select 'relation' as kind, nspname, relname as name, c.oid
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where nspname = 'public'
        union all
        select 'function', nspname, proname, p.oid
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where nspname in ('public', 'dpdp_subject', 'dpdp_retention')
        order by kind, nspname, name, oid`)).rows
      const posTables = async () => (await c.query(`
        select relname from pg_class
         where relnamespace = 'public'::regnamespace and relkind = 'r' and left(relname, 4) = 'pos_'
         order by relname`)).rows
      const before = await catalog()

      await c.query(migration)
      const installed = await posTables()
      assert.equal(installed.length, 37)

      await c.query(rollback.replace(/^--\s{2,}/gm, ''))
      assert.deepEqual(await catalog(), before, 'rollback removes POS tables and functions and preserves core and finance objects')

      // The host grants broad default access. Leave those grants on core and
      // Finance, but let the reinstalled POS tables use only their own grants.
      await c.query('alter default privileges in schema public revoke all on tables from campusos_app')
      await c.query(migration)
      assert.deepEqual(await posTables(), installed)
      const { rows: [grants] } = await c.query(`
        select has_table_privilege('campusos_app', 'pos_bills', 'UPDATE') as table_update,
               has_column_privilege('campusos_app', 'pos_bills', 'id', 'UPDATE') as id_update,
               has_table_privilege('campusos_app', 'pos_sessions', 'DELETE') as session_delete
      `)
      assert.deepEqual(grants, { table_update: false, id_update: true, session_delete: false })

      // The POS suite below needs the whole module, not 0000 alone (NEW-1473).
      const pos = join(MODULES, 'pos', 'migrations')
      for (const file of readdirSync(pos).filter((f) => f.endsWith('.sql') && !f.startsWith('0000')).sort()) {
        await c.query(readFileSync(join(pos, file), 'utf8').replaceAll('--> statement-breakpoint', ''))
      }
    })

    await t.test('POS operates with its migration grants', (testContext) => {
      const app = new URL(process.env.DATABASE_URL)
      app.pathname = `/${name}`
      const cwd = join(MODULES, 'pos')
      const env = { ...process.env, DATABASE_URL: app.toString(), MIGRATION_DATABASE_URL: at(name) }
      delete env.AUTH_DATABASE_URL
      // Start a new test runner. Node skips isolated tests inside a test worker.
      delete env.NODE_TEST_CONTEXT
      const files = readdirSync(cwd).filter((file) => file.endsWith('.test.ts'))
      const run = spawnSync(process.execPath, [
        '--import', 'tsx', '--import', POOL_EXIT, '--test', '--test-concurrency=1', '--test-reporter=tap', ...files,
      ], {
        cwd, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
      })
      assert.ifError(run.error)
      assert.equal(run.status, 0, run.stdout + run.stderr)
      const passed = run.stdout.match(/^# pass ([1-9]\d*)$/m)
      assert.ok(passed, `the POS suite must run at least one test\n${run.stdout}${run.stderr}`)
      testContext.diagnostic(`${passed[1]} POS tests passed with the migration grants`)
    })
  } finally {
    await admin((c) => c.query(`drop database "${name}"`))
  }
})

test('meetings 0000 rolls back completely, refuses parked tables and can be reapplied', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async (t) => {
  const name = `${base}_meetings_rollback`
  await admin((c) => c.query(`create database "${name}" template "${CORE}"`))
  try {
    await withClient(at(name), async (c) => {
      // academic, notices and meetings only: the module installs without parents.
      for (const m of closure('meetings').filter((id) => id !== 'meetings')) {
        const dir = join(MODULES, m, 'migrations')
        for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) await c.query(readFileSync(join(dir, file), 'utf8'))
      }
      const migration = readFileSync(join(MODULES, 'meetings', 'migrations', '0000_meeting_links.sql'), 'utf8')
      const rollback = migration.match(/^-- Rollback[^\n]*\n((?:-- {2,}[^\n]*\n)+)/m)?.[1]
      assert.ok(rollback, 'the migration documents its rollback SQL')

      await t.test('pre-flight refuses a database with one meetings table of a test build', async () => {
        await c.query('create table public.meetings_invites (id uuid primary key)')
        try {
          await assert.rejects(c.query(migration), /meetings tables already exist/)
        } finally {
          await c.query('drop table public.meetings_invites')
        }
      })

      const catalog = async () => (await c.query(`
        select 'relation' as kind, nspname, relname as name, c.oid
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where nspname = 'public'
        union all
        select 'function', nspname, proname, p.oid
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where nspname in ('public', 'dpdp_subject', 'dpdp_retention')
        order by kind, nspname, name, oid`)).rows
      // The host's broad grants, on what is there and on what a module adds: meetings then narrows its own.
      await c.query(`
        grant select, insert, update, delete on all tables in schema public to campusos_app;
        grant usage, select on all sequences in schema public to campusos_app;
        alter default privileges in schema public grant select, insert, update, delete on tables to campusos_app;
      `)
      const before = await catalog()
      await c.query(migration)
      await c.query(rollback.replace(/^--\s{2,}/gm, ''))
      assert.deepEqual(await catalog(), before, 'rollback removes the meetings tables and functions only')
      await c.query(migration)

      await t.test('meetings works without the parents module, list page included', (testContext) => {
        const app = new URL(process.env.DATABASE_URL)
        app.pathname = `/${name}`
        const cwd = join(MODULES, 'meetings')
        const env = { ...process.env, DATABASE_URL: app.toString(), MIGRATION_DATABASE_URL: at(name) }
        delete env.AUTH_DATABASE_URL
        delete env.NODE_TEST_CONTEXT
        const files = readdirSync(cwd).filter((file) => file.endsWith('.test.ts'))
        const run = spawnSync(process.execPath, ['--import', 'tsx', '--import', POOL_EXIT, '--test', '--test-concurrency=1', '--test-reporter=tap', ...files], { cwd, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
        assert.ifError(run.error)
        assert.equal(run.status, 0, run.stdout + run.stderr)
        const passed = run.stdout.match(/^# pass ([1-9]\d*)$/m)
        assert.ok(passed, `the meetings suite must run\n${run.stdout}${run.stderr}`)
        testContext.diagnostic(`${passed[1]} meetings tests passed without parents`)
      })
    })
  } finally {
    await admin((c) => c.query(`drop database "${name}"`))
  }
})
