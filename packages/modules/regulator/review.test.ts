import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import * as reg from './api'
import { pages } from './pages'
import { routes } from './routes'
import { cleanup, closeOwner, college, owner, programme, student, type College } from './fixture'

/** The findings of the P3-01 review of cuts e to i in the return tables, apart from the roll (roll.test.ts). */

const SLUG = 'reg-rev-'
after(async () => {
  await cleanup(SLUG)
  await closeOwner()
})
const code = (e: unknown) => (e as { code?: string }).code
const table = (ts: reg.ReturnTable[], id: string) => ts.find((t) => t.id === id)!
const value = (t: reg.ReturnTable, row: (string | number)[], column: string) => row[t.columns.indexOf(column)]
const route = (path: string) => routes.find((r) => r.path === path)!
const get = (c: College, path: string, qs: string) => Promise.resolve().then(() => route(path).handler(c.admin as never, new Request(`http://x/?${qs}`)))
const reads = async (c: College) => Number((await owner.query(`select count(*)::int as n from sensitive_reads where institution_id = $1`, [c.id])).rows[0]!.n)

test('closing a year, and reopening it, leaves its expenditure as it was (NEW-1600)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const mk = async (acc: string, type: string) =>
    (await owner.query(`insert into finance_accounts (institution_id, code, name, type) values ($1,$2,$2,$3::finance_account_type) returning id`, [c.id, acc, type])).rows[0]!.id as string
  const lab = await mk('1001', 'expense')
  const bank = await mk('1003', 'asset')
  const post = async (date: string, ref: string, debit: string, credit: string, reversalOf: string | null = null) =>
    (await owner.query(
      `with e as (insert into finance_journal_entries (institution_id, memo, source_module, source_ref, posting_date, reversal_of) values ($1,'x','test',$2,$3::date,$4) returning id),
       l as (insert into finance_journal_lines (institution_id, entry_id, account_id, debit_paise, credit_paise)
             select $1, e.id, v.a::uuid, v.d, v.c from e, (values ($5, 25000000::bigint, 0::bigint), ($6, 0::bigint, 25000000::bigint)) v(a, d, c))
       select id from e`,
      [c.id, ref, date, reversalOf, debit, credit],
    )).rows[0]!.id as string
  await owner.query(`insert into regulator_account_heads (account_id, institution_id, head) values ($1,$2,'opex_salaries')`, [lab, c.id])
  await post('2024-06-10', 'voucher-1', lab, bank)
  const spent = async () => table(await reg.nirfReturn(c.admin, { rankingYear: 2026 }), 'operational_expenditure').rows
  const closing = await post('2025-03-31', 'year-close:2024', bank, lab)
  assert.deepEqual(await spent(), [['opex_salaries', 250000, 0, 0]])
  await post('2025-03-31', 'reopen-2024', lab, bank, closing)
  assert.deepEqual(await spent(), [['opex_salaries', 250000, 0, 0]])
})

test('NIRF needs the state code, and says whose domicile is not recorded (NEW-1604)', async () => {
  const c = await college(SLUG)
  const p = await programme(c, 'BSC', 'undergraduate')
  await owner.query(`insert into regulator_program_facts (program_id, institution_id, nirf_type) values ($1,$2,'UG3')`, [p, c.id])
  await assert.rejects(reg.nirfReturn(c.admin, { rankingYear: 2026 }), (e) => code(e) === 'regulator_settings_missing')
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  for (const state of ['KA', 'TN', null]) {
    const id = await student(c, { programId: p, declaredOn: '2024-07-10', gender: 'F' })
    await owner.query(`update regulator_student_facts set domicile_state = $1 where student_id = $2`, [state, id])
  }
  const t = table(await reg.nirfReturn(c.admin, { rankingYear: 2026 }), 'student_strength')
  const row = t.rows.find((x) => x[0] === 'UG3')!
  assert.deepEqual(['Total', 'Within state', 'Outside state', 'State not recorded'].map((k) => value(t, row, k)), [3, 1, 1, 1])
})

test('a table that names people is a sensitive read of each, and its rows leave only as CSV (NEW-1602)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { udiseCode: '07010100101', stateCode: 'KA' })
  const p = await programme(c, 'CL8', 'school', 2)
  const section = (await owner.query(`insert into academic_sections (institution_id, program_id, label, admission_year) values ($1,$2,'8 A',2025) returning id`, [c.id, p])).rows[0]!.id
  for (let k = 0; k < 2; k++) {
    const id = await student(c, { programId: p, declaredOn: '2025-04-05', religion: 'muslim' })
    await owner.query(`insert into academic_section_members (institution_id, section_id, user_id) values ($1,$2,$3)`, [c.id, section, id])
    if (!k) await owner.query(`insert into regulator_progressions (institution_id, student_id, academic_year, kind, detail) values ($1,$2,2025,'qualifying_exam','NET')`, [c.id, id])
  }
  const staff = (await owner.query(`insert into hr_staff (institution_id, employee_code, name, designation, joined_on) values ($1,$2,'T One','PGT','2020-01-01') returning id`, [c.id, `${c.tag}-T`])).rows[0]!.id
  await owner.query(`insert into regulator_staff_facts (staff_id, institution_id, gender, is_teaching, appointment) values ($1,$2,'F',true,'regular')`, [staff, c.id])

  for (const [name, qs, tableId, people] of [
    ['udise', 'academicYear=2025', 'students', 2],
    ['udise', 'academicYear=2025', 'teachers', 1],
    ['nirf', 'rankingYear=2026', 'faculty', 1],
    ['naac', 'lastYear=2025', '5.2.3', 1],
  ] as const) {
    const before = await reads(c)
    const json = (await get(c, `/returns/${name}`, qs)) as (reg.ReturnTable & { rowCount?: number; subjects?: unknown })[]
    const served = json.find((t) => t.id === tableId)!
    assert.deepEqual([served.rows, served.rowCount, served.subjects], [[], people, undefined], `${name}/${tableId} as JSON`)
    assert.equal(await reads(c), before, 'a row count reads nobody')
    await get(c, `/returns/${name}/csv`, `${qs}&table=${tableId}`)
    assert.equal(await reads(c), before + people, `${name}/${tableId} as CSV`)
  }
  const before = await reads(c)
  await get(c, '/returns/udise/csv', 'academicYear=2025&table=gaps')
  assert.equal(await reads(c), before)
})

test('the section letter is a letter of its own, and an unrecorded pupil is blank, not "no" (NEW-1610, NEW-1611)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { udiseCode: '07010100101' })
  const p = await programme(c, 'CL8', 'school', 2)
  for (const [label, name] of [['VIII', 'a'], ['UKG', 'b'], ['8-B', 'c'], ['8C', 'd'], ['E', 'f']] as const) {
    const sec = (await owner.query(`insert into academic_sections (institution_id, program_id, label, admission_year) values ($1,$2,$3,2025) returning id`, [c.id, p, label])).rows[0]!.id
    const id = await student(c, { programId: p, declaredOn: '2025-04-05', name })
    await owner.query(`insert into academic_section_members (institution_id, section_id, user_id) values ($1,$2,$3)`, [c.id, sec, id])
  }
  const r = await reg.udiseReturn(c.admin, { academicYear: 2025 })
  const t = table(r, 'students')
  const by = Object.fromEntries(t.rows.map((x) => [value(t, x, '4.1.1 Name'), x]))
  assert.deepEqual(['A', 'B', 'C', 'D', 'F'].map((n) => value(t, by[n]!, 'Section')), [reg.GAP, reg.GAP, 'B', 'C', 'E'])
  assert.deepEqual(['4.1.16 EWS', '4.1.17 CWSN', '4.1.18 Indian national', '4.2.6 RTE 12C'].map((k) => value(t, by.A!, k)), ['', '', '', ''])
  assert.ok(table(r, 'gaps').rows.some((x) => String(x[0]).startsWith('5 pupils')))
})

test('bad input is refused as input, and the export records its reference date (NEW-1612, NEW-1614)', async () => {
  const c = await college(SLUG)
  await assert.rejects(reg.aisheReturn(c.admin, { surveyYear: 2024, asOn: 'garbage' }), (e) => code(e) === 'invalid')
  await assert.rejects(reg.aisheReturn(c.admin, { surveyYear: 2024, asOn: '2024-02-30' }), (e) => code(e) === 'invalid')
  const page = pages.find((x) => x.path === '/aishe')!
  await assert.rejects(page.load!(c.admin as never, new Request('http://x/?surveyYear=abc')), (e) => code(e) === 'invalid')
  await get(c, '/returns/aishe/csv', 'surveyYear=2024&asOn=2024-11-01&table=gaps')
  const detail = (await owner.query(`select detail from audit_log where institution_id = $1 and action = 'return.exported'`, [c.id])).rows[0]!.detail as { asOn?: string }
  assert.equal(detail.asOn, '2024-11-01')
})

test('an intake never entered is a gap, not a nought (NEW-1616)', async () => {
  const c = await college(SLUG)
  await reg.saveSettings(c.admin, { stateCode: 'KA' })
  const a = await programme(c, 'AAA', 'undergraduate')
  const b = await programme(c, 'BBB', 'undergraduate')
  await owner.query(`insert into regulator_program_facts (program_id, institution_id, nirf_type) values ($1,$2,'UG3')`, [a, c.id])
  await owner.query(`insert into regulator_intakes (institution_id, program_id, academic_year, sanctioned) values ($1,$2,2024,2)`, [c.id, a])
  for (const p of [a, b, b]) await student(c, { programId: p, declaredOn: '2024-07-10' })
  const si = table(await reg.nirfReturn(c.admin, { rankingYear: 2026 }), 'sanctioned_intake')
  const ug3 = si.rows.find((x) => x[0] === 'UG3')!
  assert.deepEqual([value(si, ug3, '2024-25'), value(si, ug3, '2023-24')], [2, reg.GAP])
  // Only the programme with an intake entered is measured against it.
  const t = table(await reg.naacReturn(c.admin, { lastYear: 2025 }), '2.1.1')
  assert.deepEqual(t.rows.find((x) => x[0] === '2024-25')!.slice(1), [2, 3, '50.00'])
})
