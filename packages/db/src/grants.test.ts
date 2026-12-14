import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { auditLog } from './audit'
import { authDb, db, withTenant } from './client'
import { institutionModules, institutions, users } from './schema'
import { cpSync, mkdtempSync, readFileSync as readSql, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'

/**
 * What the application role may touch, checked against the database rather
 * than against intentions.
 *
 * The application role is what every request runs as, so it is what an
 * injection or a misbehaving plugin gets. It must not be able to read another
 * tenant's credentials (SEC-05), entitle or un-suspend a tenant (SEC-05),
 * rewrite the audit trail (AUD-01) or delete a person and their records with
 * them (DATA-09). The owner may do none of the audit-trail rewriting either:
 * the trigger binds every role, and only offboarding an institution removes
 * its trail.
 */

const SLUG = 'grants-test'
let inst: string
let person: string

/** Postgres's message, which drizzle hangs off `.cause`. */
const says = (re: RegExp) => (e: unknown) => {
  let text = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) text += x.message + '\n'
  return re.test(text)
}
const denied = says(/permission denied/)
const appendOnly = says(/audit_log is append-only/)

before(async () => {
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: SLUG, name: 'Grants College', allowedEmailDomains: ['grants.test'] })
    .returning({ id: institutions.id })
  inst = i!.id
  const [u] = await authDb
    .insert(users)
    .values({ email: 'person@grants.test', institutionId: inst, role: 'faculty', name: 'A Person' })
    .returning({ id: users.id })
  person = u!.id
  await withTenant(inst, (tx) =>
    tx.insert(auditLog).values({
      institutionId: inst, actorId: person, moduleId: 'core', action: 'test.event',
      entity: 'users', entityId: person, reason: 'a trail to protect',
    }),
  )
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

test('the application role holds exactly the planned privileges on core control tables (SEC-05, AUD-01)', async () => {
  const want: Record<string, string[]> = {
    sessions: [],
    accounts: [],
    verificationToken: [],
    device_tokens: [],
    auth_mfa: [],
    institutions: ['SELECT'],
    institution_modules: ['SELECT'],
    audit_log: ['INSERT', 'SELECT'],
    audit_chain: ['SELECT'],
    sensitive_reads: ['INSERT', 'SELECT'],
    privacy_officers: ['INSERT', 'SELECT', 'UPDATE'],
    breach_incidents: ['INSERT', 'SELECT', 'UPDATE'],
    platform_audit_log: [],
    users: ['INSERT', 'SELECT', 'UPDATE'],
  }
  const got = await authDb.execute<{ t: string; p: string[] }>(sql`
    select t, array(
      select p from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
       where has_table_privilege('campusos_app', format('public.%I', t), p)
       order by p) as p
      from unnest(${sql.raw(`array[${Object.keys(want).map((t) => `'${t}'`).join(', ')}]`)}::text[]) t`)
  const actual = Object.fromEntries(got.rows.map((r) => [r.t, r.p]))
  assert.deepEqual(actual, want)
})

test('the application role cannot read credentials (SEC-05)', async () => {
  for (const table of ['sessions', 'accounts', '"verificationToken"', 'device_tokens', 'auth_mfa']) {
    await assert.rejects(
      () => withTenant(inst, (tx) => tx.execute(sql.raw(`select 1 from ${table} limit 1`))),
      denied,
      table,
    )
  }
})

test('the application role cannot entitle, un-suspend or rename a tenant (SEC-05)', async () => {
  await assert.rejects(
    () => withTenant(inst, (tx) => tx.update(institutions).set({ suspendedAt: null }).where(eq(institutions.id, inst))),
    denied,
  )
  await assert.rejects(
    () => withTenant(inst, (tx) => tx.insert(institutionModules).values({ institutionId: inst, moduleId: 'finance', enabled: true })),
    denied,
  )
  await assert.rejects(
    () => db.insert(institutions).values({ slug: 'grants-forged', name: 'Forged', allowedEmailDomains: [] }),
    denied,
  )
})

test('the application role cannot rewrite or delete the audit trail (AUD-01)', async () => {
  await assert.rejects(
    () => withTenant(inst, (tx) => tx.update(auditLog).set({ reason: 'tampered' }).where(eq(auditLog.institutionId, inst))),
    denied,
  )
  await assert.rejects(
    () => withTenant(inst, (tx) => tx.delete(auditLog).where(eq(auditLog.institutionId, inst))),
    denied,
  )
})

test('the application role cannot delete a person (DATA-09)', async () => {
  await assert.rejects(
    () => withTenant(inst, (tx) => tx.delete(users).where(eq(users.id, person))),
    denied,
  )
})

test('the audit trail is append-only for the owner too (AUD-01)', async () => {
  await assert.rejects(
    () => authDb.update(auditLog).set({ reason: 'tampered' }).where(eq(auditLog.institutionId, inst)),
    appendOnly,
  )
  await assert.rejects(() => authDb.delete(auditLog).where(eq(auditLog.institutionId, inst)), appendOnly)
  // Since P0-02 the chain's foreign key refuses a bare truncate before the guard
  // runs; truncating both together reaches the guards.
  await assert.rejects(() => authDb.execute(sql`truncate audit_log`), says(/append-only|referenced in a foreign key constraint/))
  await assert.rejects(() => authDb.execute(sql`truncate audit_log, audit_chain`), says(/append-only/))
  // Deleting a person who has a trail would null the actor on every row they
  // wrote. That is a rewrite too, so it is refused: people are erased instead.
  await assert.rejects(() => authDb.delete(users).where(eq(users.id, person)), appendOnly)
  const [row] = await withTenant(inst, (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, person)))
  assert.equal(row!.reason, 'a trail to protect')
  assert.equal(row!.actorId, person)
})

test('the two definer functions answer only for the caller’s own institution (SEC-05)', async () => {
  const [elsewhere] = await authDb
    .insert(institutions)
    .values({ slug: 'grants-elsewhere', name: 'Elsewhere', allowedEmailDomains: [] })
    .returning({ id: institutions.id })
  try {
    const [u] = await authDb
      .insert(users)
      .values({ email: 'guardian@grants-elsewhere.test', institutionId: elsewhere!.id, role: 'parent' })
      .returning({ id: users.id })
    await authDb.execute(sql`insert into sessions ("sessionToken", "userId", expires) values ('grants-elsewhere', ${u!.id}, now() + interval '1 day')`)

    // Ending another institution's guardian's sessions ends none of them.
    const ended = await withTenant(inst, (tx) => tx.execute<{ n: number }>(sql`select campusos_end_sessions(${u!.id}) as n`))
    assert.equal(ended.rows[0]!.n, 0)
    const left = await authDb.execute<{ n: number }>(sql`select count(*)::int as n from sessions where "userId" = ${u!.id}`)
    assert.equal(left.rows[0]!.n, 1)
    // In their own institution, it does.
    const own = await withTenant(elsewhere!.id, (tx) => tx.execute<{ n: number }>(sql`select campusos_end_sessions(${u!.id}) as n`))
    assert.equal(own.rows[0]!.n, 1)

    // A job may lock and read only its own institution, and never outside one.
    const elsewhereGate = sql`select * from campusos_job_gate(${elsewhere!.id}, null)`
    await assert.rejects(() => withTenant(inst, (tx) => tx.execute(elsewhereGate)), says(/its own institution/))
    await assert.rejects(() => db.execute(sql`select * from campusos_job_gate(${inst}, null)`), says(/its own institution/))
    const gate = await withTenant(inst, (tx) => tx.execute<{ is_active: boolean }>(sql`select * from campusos_job_gate(${inst}, 'finance')`))
    assert.equal(gate.rows[0]!.is_active, true)
  } finally {
    await authDb.delete(institutions).where(eq(institutions.id, elsewhere!.id))
  }
})

test('offboarding an institution still removes it and its trail', async () => {
  const [gone] = await authDb
    .insert(institutions)
    .values({ slug: 'grants-offboard', name: 'Leaving', allowedEmailDomains: [] })
    .returning({ id: institutions.id })
  const [u] = await authDb
    .insert(users)
    .values({ email: 'leaver@grants-offboard.test', institutionId: gone!.id, role: 'faculty' })
    .returning({ id: users.id })
  await withTenant(gone!.id, (tx) =>
    tx.insert(auditLog).values({
      institutionId: gone!.id, actorId: u!.id, moduleId: 'core', action: 'test.event',
      entity: 'users', entityId: u!.id, reason: 'leaving with the institution',
    }),
  )
  await authDb.delete(institutions).where(eq(institutions.id, gone!.id))
  const left = await authDb.execute<{ n: number }>(sql`
    select (select count(*) from audit_log where institution_id = ${gone!.id})::int
         + (select count(*) from users where institution_id = ${gone!.id})::int as n`)
  assert.equal(left.rows[0]!.n, 0)
})

/**
 * Installed access inventory (P1-15a.4): every ACL of the application and auth roles and PUBLIC in the public
 * schema, and the SECURITY DEFINER functions anyone may execute, as recorded after migrate plus install --all
 * (scripts/snapshot-grants.mjs --write). Any other right is drift.
 */
test('app and auth rights match the recorded inventory', async (t) => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const { createRequire } = await import('node:module')
  // @ts-expect-error the script is plain JavaScript
  const { snapshot } = (await import('../../../scripts/snapshot-grants.mjs')) as { snapshot: (c: { query: (t: string, v?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown> }
  const require = createRequire(import.meta.url)
  const { Client } = require('pg') as typeof import('pg')
  const client = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await client.connect()
  try {
    // has_table_privilege raises on a role that does not exist (platform CI never creates the auth role): ask for it first (NEW-795).
    const roles = await client.query(`select case when to_regrole('campusos_auth') is null then false else has_table_privilege('campusos_auth', 'users', 'select') end as auth_ready`)
    if (!roles.rows[0].auth_ready) return t.skip('the auth role has no grants here: run web migrate with AUTH_DATABASE_URL and install --all first')
    const recorded = JSON.parse(readFileSync(resolve(import.meta.dirname, 'grants-inventory.json'), 'utf8'))
    assert.deepEqual(await snapshot(client), recorded, 'rights drifted from packages/db/src/grants-inventory.json')

    // Negative controls, each in a transaction that is rolled back: an unexpected app right and an unexpected PUBLIC execute.
    await client.query('begin')
    await client.query('grant insert on audit_chain to campusos_app')
    assert.notDeepEqual(await snapshot(client), recorded, 'an extra app right must be reported')
    await client.query('rollback')
    await client.query('begin')
    await client.query('create function public.p115_probe() returns int language sql security definer as $$ select 1 $$')
    assert.notDeepEqual(await snapshot(client), recorded, 'an unexpected PUBLIC definer function must be reported')
    await client.query('rollback')
    assert.deepEqual(await snapshot(client), recorded, 'the controls left nothing behind')

    // Credentials and internal counters are out of reach however the rights were obtained (effective, inherited ones too).
    const effective = (role: string, table: string, privilege: string) =>
      client.query('select has_table_privilege($1, $2, $3) as ok', [role, `public.${table}`, privilege]).then((r) => r.rows[0].ok as boolean)
    for (const table of ['sessions', 'accounts', '"verificationToken"', 'device_tokens', 'rate_limit_counters', 'platform_audit_log']) {
      for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) assert.equal(await effective('campusos_app', table, privilege), false, `app ${privilege} ${table}`)
    }
    const hasMfa = (await client.query(`select to_regclass('public.auth_mfa') is not null as p`)).rows[0].p
    if (hasMfa) for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) assert.equal(await effective('campusos_app', 'auth_mfa', privilege), false, `app ${privilege} auth_mfa`)
    for (const table of ['audit_log', 'audit_chain', 'institutions', 'institution_modules', 'plugin_migrations', 'installed_plugins']) {
      assert.equal(await effective('campusos_app', table, 'SELECT'), true, `app SELECT ${table} is explicit`)
    }
  } finally {
    await client.end()
  }
})

/** Postgres owner connection to a named database on the same server as MIGRATION_DATABASE_URL. */
const ownerUrl = (database: string) => {
  const u = new URL(process.env.MIGRATION_DATABASE_URL!)
  u.pathname = `/${database}`
  return u.toString()
}

test('core session timestamps upgrade and MFA rows stay off the app role (NEW-455, NEW-477)', async () => {
  const require = createRequire(import.meta.url)
  const pg = require('pg') as typeof import('pg')
  const { drizzle } = require('drizzle-orm/node-postgres')
  const { migrate } = require('drizzle-orm/node-postgres/migrator')
  const migrations = resolvePath(import.meta.dirname, '..', 'migrations')
  const scratch = 'campusos_p115_up28'
  const admin = new pg.Client({ connectionString: ownerUrl('postgres') })
  await admin.connect()
  await admin.query(`drop database if exists ${scratch} with (force)`)
  await admin.query(`create database ${scratch}`)
  const dir = mkdtempSync(join(tmpdir(), 'p115-up28-'))
  const db = new pg.Client({ connectionString: ownerUrl(scratch) })
  try {
    // Previous level: every migration before 0024.
    cpSync(migrations, dir, { recursive: true })
    const journal = JSON.parse(readSql(join(dir, 'meta', '_journal.json'), 'utf8'))
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 24)
    writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify(journal))
    await db.connect()
    await migrate(drizzle(db), { migrationsFolder: dir })
    const [{ id: instId }] = (await db.query(`insert into institutions (slug, name, allowed_email_domains) values ('up28', 'Up', '{}') returning id`)).rows
    const [{ id: uid }] = (await db.query(`insert into users (id, email, institution_id, role) values (gen_random_uuid()::text, 'p@up28.test', $1, 'faculty') returning id`, [instId])).rows
    await db.query(`insert into sessions ("sessionToken", "userId", expires) values ('long', $1, now() + interval '30 days'), ('short', $1, now() + interval '10 minutes')`, [uid])
    const before = (await db.query('select clock_timestamp() as t')).rows[0].t as Date
    const sqlText = readSql(join(migrations, '0024_session_mfa.sql'), 'utf8')
    for (const part of sqlText.split('--> statement-breakpoint')) await db.query(part)
    const after = (await db.query('select clock_timestamp() as t')).rows[0].t as Date
    const rows = (await db.query(`select "sessionToken" as tok, created_at, mfa_verified_at, expires <= now() + interval '30 minutes' as clamped, expires > now() + interval '9 minutes' as kept from sessions order by 1`)).rows
    assert.equal(rows.length, 2)
    for (const r of rows) {
      assert.ok(r.created_at >= before && r.created_at <= after, 'created_at is the migration time')
      assert.equal(r.mfa_verified_at, null)
      assert.equal(r.clamped, true)
    }
    assert.equal(rows.find((r) => r.tok === 'short')!.kept, true, 'a shorter expiry is never extended')
    const acl = (await db.query(`select has_table_privilege('campusos_app', 'public.auth_mfa', p) as ok from unnest(array['SELECT','INSERT','UPDATE','DELETE']) p`)).rows
    assert.deepEqual(acl.map((r) => r.ok), [false, false, false, false])
  } finally {
    await db.end().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
    await admin.query(`drop database if exists ${scratch} with (force)`)
    await admin.end()
  }
})

test('erasure clears the subject MFA factor without returning its contents (NEW-455)', async () => {
  const [elsewhere] = await authDb
    .insert(institutions)
    .values({ slug: 'grants-mfa-elsewhere', name: 'Elsewhere', allowedEmailDomains: [] })
    .returning({ id: institutions.id })
  try {
    const [u] = await authDb
      .insert(users)
      .values({ email: 'erased@grants.test', institutionId: inst, role: 'faculty', erasedAt: new Date() })
      .returning({ id: users.id })
    await authDb.execute(sql`insert into auth_mfa (user_id, institution_id, secret_cipher, enrollment_expires_at) values (${u!.id}, ${inst}, 'v1.k1.x.y.z', now() + interval '10 minutes')`)
    // Another institution cannot clear it, and the row stays.
    await assert.rejects(() => withTenant(elsewhere!.id, (tx) => tx.execute(sql`select campusos_forget_credentials(${u!.id})`)), says(/only for a person erased in this institution/))
    assert.equal((await authDb.execute<{ n: number }>(sql`select count(*)::int as n from auth_mfa where user_id = ${u!.id}`)).rows[0]!.n, 1)
    const out = await withTenant(inst, (tx) => tx.execute<{ c: Record<string, number> }>(sql`select campusos_forget_credentials(${u!.id}) as c`))
    assert.deepEqual(Object.keys(out.rows[0]!.c).sort(), ['accounts', 'device_tokens', 'invitations', 'sessions'])
    assert.equal((await authDb.execute<{ n: number }>(sql`select count(*)::int as n from auth_mfa where user_id = ${u!.id}`)).rows[0]!.n, 0)
  } finally {
    await authDb.delete(institutions).where(eq(institutions.id, elsewhere!.id))
  }
})
