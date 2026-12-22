import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import * as reg from './api'
import { cleanup, closeOwner, college, owner, programme, student } from './fixture'

/** NIRF DCS tables from live data (P3-02c, decision 2183). */

const SLUG = 'reg-nirf-'
after(async () => {
  await cleanup(SLUG)
  await closeOwner()
})
const table = (ts: reg.ReturnTable[], id: string) => ts.find((t) => t.id === id)!

test('cohort years follow the template', () => {
  assert.equal(reg.nirfCohorts(2026, 'UG3')[0], 2020)
  assert.equal(reg.nirfCohorts(2026, 'UG4')[0], 2019)
  assert.equal(reg.nirfCohorts(2026, 'PG2')[0], 2021)
  assert.equal(reg.nirfCohorts(2026, 'PGINT')[0], 2018)
  assert.deepEqual(reg.nirfCohorts(2026, 'UG3'), [2020, 2021, 2022])
})

test('median salary of an even count is the mean of the middle two, in rupees', () => {
  assert.equal(reg.medianRupees([]), null)
  assert.equal(reg.medianRupees([300_000_00, 100_000_00, 200_000_00]), 200_000)
  // Middle two 4,00,000.00 and 4,00,001.01 average 4,00,000.505, which rounds half up to 4,00,001.
  assert.equal(reg.medianRupees([100_000_00, 400_000_00, 400_001_01, 900_000_00]), 400_001)
})

test('expenditure sums only tagged accounts in the financial year', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const mk = async (code: string, type: string) =>
    (await owner.query(`insert into finance_accounts (institution_id, code, name, type) values ($1,$2,$2,$3::finance_account_type) returning id`, [c.id, code, type])).rows[0]!.id as string
  const lab = await mk('1001', 'expense')
  const other = await mk('1002', 'expense')
  const bank = await mk('1003', 'asset')
  const post = (date: string, account: string, paise: number) =>
    owner.query(
      `with e as (insert into finance_journal_entries (institution_id, memo, source_module, source_ref, posting_date) values ($1,'x','test',$2,$3::date) returning id)
       insert into finance_journal_lines (institution_id, entry_id, account_id, debit_paise, credit_paise)
       select $1, e.id, v.a::uuid, v.d, v.c from e, (values ($4, $5::bigint, 0::bigint), ($6, 0::bigint, $5::bigint)) v(a, d, c)`,
      [c.id, `${date}-${account}`, date, account, paise, bank],
    )
  await post('2024-03-31', lab, 10_000_00) // financial year 2023
  await post('2024-04-01', lab, 25_000_00) // financial year 2024
  await post('2024-04-01', other, 99_000_00) // untagged
  await owner.query(`insert into regulator_account_heads (account_id, institution_id, head) values ($1,$2,'capex_lab_equipment')`, [lab, c.id])
  const t = table(await reg.nirfReturn(c.admin, { rankingYear: 2026 }), 'capital_expenditure')
  // Years shown are 2024, 2023 and 2022 for ranking year 2026.
  assert.deepEqual(t.columns, ['Head', '2024-25', '2023-24', '2022-23'])
  assert.deepEqual(t.rows, [['capex_lab_equipment', 25_000, 10_000, 0]])
})

test('programmes without a NIRF type are listed as gaps, and typed ones are counted', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const typed = await programme(c, 'BTECH', 'undergraduate', 8)
  await programme(c, 'BCOM', 'undergraduate', 6)
  await withTenant(c.id, async (tx) => {
    await tx.execute(sql`insert into regulator_program_facts (program_id, institution_id, nirf_type) values (${typed}, ${c.id}, 'UG4')`)
    await tx.execute(sql`insert into regulator_intakes (institution_id, program_id, academic_year, sanctioned) values (${c.id}, ${typed}, 2023, 60)`)
  })
  await student(c, { programId: typed, declaredOn: '2023-07-10', category: 'ews', gender: 'F' })
  const r = await reg.nirfReturn(c.admin, { rankingYear: 2026 })
  assert.ok(table(r, 'gaps').rows.some((x) => String(x[0]).includes('BCOM')))
  assert.ok(!table(r, 'gaps').rows.some((x) => String(x[0]).includes('BTECH')))
  const si = table(r, 'sanctioned_intake')
  assert.equal(si.rows.find((x) => x[0] === 'UG4')![si.columns.indexOf('2023-24')], 60)
  const pl = table(r, 'placement_UG4')
  assert.equal(pl.rows[0]![0], '2019-20')
  // Cohort 2023 is not among UG4's 2019 to 2021 cohorts, so nothing is admitted in them.
  assert.equal(pl.rows[0]![2], 0)
  const s = table(r, 'student_strength').rows.find((x) => x[0] === 'UG4')!
  assert.equal(s[2], 1) // Female, on the rolls on 30 Sep 2024
  assert.equal(s[7], 1) // economically backward (EWS)
})

test('the NIRF return refuses faculty and exports a table with its header first', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  await assert.rejects(reg.nirfReturn(c.faculty, { rankingYear: 2026 }), (e) => (e as { code?: string }).code === 'forbidden')
  const tables = await reg.nirfReturn(c.admin, { rankingYear: 2026 })
  const out = await reg.exportTable(c.admin, 'nirf', tables, 'sanctioned_intake', 2026)
  assert.ok(Buffer.from(out.bytes).toString('utf8').startsWith('Programme type,2024-25'))
})
