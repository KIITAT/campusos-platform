import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { authDb, db, withTenant } from './client'
import { institutionProfile, profileWithin, todayWithin, TODAY, ZONE } from './profile'
import { institutions } from './schema'

// One organisation profile per institution (P2-30 cut a, D2480 to D2483, D2513). `authDb` is the owner here: the tables of every
// module exist in this database, finance included, and core writes them with plain SQL because it must not import a module.

// The owner handle is typed without the schema, so its transaction is cast to what the helpers take.
type Tx = Parameters<typeof profileWithin>[0]
const INDIA = { country: 'IN', timeZone: 'Asia/Kolkata', baseCurrency: 'INR', fiscalYearStartMonth: 4, locale: 'en-IN' }

async function tenant(t: TestContext) {
  const [inst] = await authDb.insert(institutions).values({ slug: 'pr-' + randomUUID(), name: 'Profile' }).returning()
  t.after(async () => { await authDb.delete(institutions).where(eq(institutions.id, inst!.id)) })
  return inst!.id
}
const finance = (id: string, zone: string, currency: string, month: number) => authDb.execute(sql`insert into finance_settings
  (institution_id, time_zone, base_currency, fiscal_year_start_month) values (${id}, ${zone}, ${currency}, ${month})`)
const profile = (id: string, zone: string, country = 'GB') => authDb.execute(sql`insert into institution_profile
  (institution_id, country, time_zone, base_currency, fiscal_year_start_month, locale) values (${id}, ${country}, ${zone}, 'USD', 7, 'en-GB')`)

/** Runs `fn` in an owner transaction for one tenant, then rolls everything back. */
async function rolledBack(id: string, fn: (tx: Tx) => Promise<void>) {
  const undo = new Error('undo')
  await assert.rejects(authDb.transaction(async tx => {
    await tx.execute(sql`select set_config('app.institution_id', ${id}, true)`)
    await fn(tx as unknown as Tx)
    throw undo
  }), (e: unknown) => e === undo)
}
const code = (want: string) => (e: unknown) => {
  for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) if (x.code === want) return true
  return false
}

test('no row reads as India, field by field', async t => {
  const none = await tenant(t), standard = await tenant(t)
  await authDb.execute(sql`insert into finance_settings (institution_id) values (${standard})`)
  for (const id of [none, standard]) assert.deepEqual(await withTenant(id, profileWithin), INDIA)
})

test('finance is the source until the mirror exists', async t => {
  const id = await tenant(t)
  await finance(id, 'Europe/London', 'GBP', 1)
  const books = { timeZone: 'Europe/London', baseCurrency: 'GBP', fiscalYearStartMonth: 1 }
  await rolledBack(id, async tx => {
    await tx.execute(sql`drop trigger if exists institution_profile_mirror on institution_profile`)
    assert.deepEqual(await profileWithin(tx), { ...INDIA, ...books })
    assert.equal((await tx.execute(sql`select public.campusos_zone() as z`)).rows[0]!.z, 'Europe/London')
    await tx.execute(sql`insert into institution_profile (institution_id, country, time_zone, base_currency, fiscal_year_start_month, locale)
      values (${id}, 'AE', 'Asia/Dubai', 'AED', 7, 'en-AE')`)
    assert.deepEqual(await profileWithin(tx), { country: 'AE', locale: 'en-AE', ...books })
  })
})

test('a host without finance reads the profile', async t => {
  const id = await tenant(t)
  await rolledBack(id, async tx => {
    await tx.execute(sql`alter table finance_settings rename to finance_settings_away`)
    assert.deepEqual(await profileWithin(tx), INDIA)
    await tx.execute(sql`insert into institution_profile (institution_id, country, time_zone, base_currency, fiscal_year_start_month, locale)
      values (${id}, 'GB', 'Europe/London', 'GBP', 8, 'en-GB')`)
    assert.deepEqual(await profileWithin(tx), { country: 'GB', timeZone: 'Europe/London', baseCurrency: 'GBP', fiscalYearStartMonth: 8, locale: 'en-GB' })
  })
})

test("another institution's profile is invisible", async t => {
  const a = await tenant(t), b = await tenant(t)
  await profile(a, 'Europe/London')
  await profile(b, 'Asia/Dubai', 'AE')
  const seen = await withTenant(a, tx => tx.select({ id: institutionProfile.institutionId }).from(institutionProfile))
  assert.deepEqual(seen, [{ id: a }])
  assert.equal((await db.select().from(institutionProfile)).length, 0)
})

test('the application role cannot write a profile', async t => {
  const a = await tenant(t), b = await tenant(t)
  await profile(a, 'Europe/London')
  for (const write of [
    sql`insert into institution_profile (institution_id) values (${b})`,
    sql`update institution_profile set country = 'FR'`,
    sql`delete from institution_profile`,
  ]) await assert.rejects(withTenant(b, tx => tx.execute(write)), code('42501'))
})

test('without a tenant it throws', async () => {
  await assert.rejects(db.transaction(profileWithin), /without a tenant/)
  await assert.rejects(db.transaction(tx => todayWithin(tx)), /without a tenant/)
})

test('the day follows the tenant', async t => {
  const east = await tenant(t), west = await tenant(t)
  await finance(east, 'Pacific/Kiritimati', 'INR', 4)
  await finance(west, 'Pacific/Pago_Pago', 'INR', 4)
  const at = new Date('2026-12-24T10:30:00Z')
  assert.equal(await withTenant(east, tx => todayWithin(tx, at)), '2026-12-25')
  assert.equal(await withTenant(west, tx => todayWithin(tx, at)), '2026-12-23')
  const now = async (id: string) => (await withTenant(id, tx => tx.execute(sql`select ${TODAY}::text as day, ${ZONE} as zone`))).rows[0]!
  const [e, w] = [await now(east), await now(west)]
  assert.equal(e.zone, 'Pacific/Kiritimati')
  assert.notEqual(e.day, w.day)
  assert.equal(await withTenant(east, tx => todayWithin(tx)), e.day)
})

test('the zone is read once per query', async t => {
  const id = await tenant(t)
  const plan = await withTenant(id, tx => tx.execute(sql`explain select (g at time zone ${ZONE})::date
    from generate_series(now(), now() + interval '999 minutes', interval '1 minute') g`))
  assert.match(plan.rows.map(r => r['QUERY PLAN']).join('\n'), /InitPlan/)
})

test('row-level security is on, with a policy', async () => {
  const [table] = (await authDb.execute(sql`select relrowsecurity as on, (select count(*)::int from pg_policies
    where schemaname = 'public' and tablename = 'institution_profile' and policyname = 'institution_profile_tenant_isolation') as policies
    from pg_class where oid = 'public.institution_profile'::regclass`)).rows
  assert.deepEqual(table, { on: true, policies: 1 })
})

test('a query that asks the profile may still run in parallel (NEW-2193)', async () => {
  const marks = (await authDb.execute(sql`select proname as name, proparallel as parallel from pg_proc
    where pronamespace = 'public'::regnamespace and proname in ('campusos_profile', 'campusos_today', 'campusos_zone') order by 1`)).rows
  assert.deepEqual(marks, ['campusos_profile', 'campusos_today', 'campusos_zone'].map(name => ({ name, parallel: 's' })))
})
