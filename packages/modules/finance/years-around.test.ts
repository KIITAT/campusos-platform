import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { fiscalYearsAround, type Actor } from './api'

const SLUG = 'fin-around-'

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

test('looking at the trial balance creates no financial year (NEW-1885)', async () => {
  const tag = `${SLUG}1`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Around', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const [u] = await authDb.insert(users).values({ email: `adm@${tag}.test`, institutionId: i!.id, role: 'institution_admin', name: 'Adm' }).returning({ id: users.id })
  const actor: Actor = { id: u!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: i!.id }
  const years = async () => (await authDb.execute<{ n: number }>(sql`select count(*)::int as n from finance_fiscal_years where institution_id = ${i!.id}`)).rows[0]!.n
  assert.deepEqual(await fiscalYearsAround(actor, '2026-10-01'), { current: undefined, last: undefined })
  assert.equal(await years(), 0)
  // A year the institution does have is still found by its dates.
  await authDb.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on) values (${i!.id}, 'first', '2025-01-01', '2026-03-31')`)
  // No year covers October 2026, but the one ending the day before that April-to-March year does.
  assert.deepEqual(await fiscalYearsAround(actor, '2026-10-01'), { current: undefined, last: { startsOn: '2025-01-01', endsOn: '2026-03-31' } })
  assert.deepEqual(await fiscalYearsAround(actor, '2026-02-01'), { current: { startsOn: '2025-01-01', endsOn: '2026-03-31' }, last: undefined })
  assert.equal(await years(), 1)
})
