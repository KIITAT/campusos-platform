import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, corePool, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer } from '@campusos/module-finance/api'
import { createFeeItem, duesPage, duesReport, issueInvoices, offlinePayers, type Actor } from './api'
import { chargesFor, noteOwed } from './api/operations'
import { pages } from './pages'

/**
 * NEW-2648 part A: what one visit to the dues costs, told by the work done and not by the clock: which
 * statements are sent, and how many rows each step of their plans goes through.
 */

const SLUG = 'fees-duesplan-'
const STUDENTS = 1205
let tenant = ''
let clerk: Actor
let term = ''
let programme = ''

after(async () => { await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`)) })

before(async () => {
  const tag = `${SLUG}1`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Plan College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  tenant = i!.id
  const people = await authDb.insert(users).values((['institution_admin', 'accounts_staff'] as const).map((role, k) => ({ email: `o${k}@${tag}.test`, institutionId: tenant, role, name: `Office ${k}` }))).returning({ id: users.id })
  const admin: Actor = { id: people[0]!.id, email: `o0@${tag}.test`, role: 'institution_admin', institutionId: tenant }
  clerk = { id: people[1]!.id, email: `o1@${tag}.test`, role: 'accounts_staff', institutionId: tenant }

  const dept = await academic.createDepartment(admin, { code: 'cse', name: 'CSE' })
  programme = (await academic.createProgram(admin, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })).id
  term = (await academic.createTerm(admin, { code: 't1', name: 'Sem 1', startsOn: '2026-01-05', endsOn: '2026-05-30' })).id
  await academic.setCurrentTerm(admin, { termId: term })

  await authDb.execute(sql`insert into users (id, email, institution_id, role, name)
    select gen_random_uuid()::text, 'p' || g || '@' || ${tag} || '.test', ${tenant}::uuid, 'student', 'Student ' || lpad(g::text, 5, '0')
      from generate_series(1, ${STUDENTS}::int) g`)
  await authDb.execute(sql`insert into academic_student_programs (institution_id, student_id, program_id, declared_on)
    select ${tenant}::uuid, u.id, ${programme}::uuid, '2025-07-01' from users u where u.institution_id = ${tenant}::uuid and u.role = 'student'`)
  // Two batches and three categories, so six groups of students who are priced alike.
  for (const [year, half] of [[2024, 0], [2025, 1]] as const) {
    const [section] = (await authDb.execute(sql`insert into academic_sections (institution_id, program_id, label, admission_year) values (${tenant}, ${programme}::uuid, 'A', ${year}) returning id`)).rows as { id: string }[]
    await authDb.execute(sql`insert into academic_section_members (institution_id, section_id, user_id)
      select ${tenant}::uuid, ${section!.id}::uuid, u.id from users u where u.institution_id = ${tenant}::uuid and u.role = 'student' and right(u.name, 5)::int % 2 = ${half}::int`)
  }
  await authDb.execute(sql`insert into academic_student_profiles (student_id, institution_id, category)
    select u.id, ${tenant}::uuid, (array['general', 'obc', 'sc'])[1 + right(u.name, 5)::int % 3] from users u where u.institution_id = ${tenant}::uuid and u.role = 'student'`)
  await setSingleOfficer(admin, { enabled: true, reason: 'test fixture: one officer' })
  const tuition = await createFeeItem(admin, { programId: programme, termId: term, label: 'Tuition', amount: '45000' })
  await issueInvoices(admin, { termId: term })
  await authDb.execute(sql`insert into fee_waivers (institution_id, student_id, fee_item_id, amount_paise, reason)
    select ${tenant}::uuid, u.id, ${tuition.id}::uuid, 100, 'test waiver' from users u where u.institution_id = ${tenant}::uuid and u.role = 'student' and right(u.name, 5)::int % 4 = 0`)
  for (const t of ['academic_student_programs', 'academic_section_members', 'academic_sections', 'academic_student_profiles', 'fee_invoices', 'fee_items', 'fee_waivers', 'users']) await authDb.execute(sql.raw(`analyze ${t}`))
})

type Sent = { text: string; values: unknown[] }

/** Every statement `run` sends, one list for each connection. */
async function sent(run: () => Promise<unknown>): Promise<Sent[][]> {
  const probe = await corePool.connect()
  const proto = Object.getPrototypeOf(probe) as { query: (...a: unknown[]) => unknown }
  probe.release()
  const real = proto.query
  const connections = new Map<unknown, Sent[]>()
  proto.query = function (this: unknown, ...a: unknown[]) {
    const q = a[0] as string | { text: string }
    const list = connections.get(this) ?? []
    connections.set(this, list)
    list.push({ text: typeof q === 'string' ? q : q.text, values: (Array.isArray(a[1]) ? a[1] : []) as unknown[] })
    return real.apply(this, a)
  }
  try {
    await run()
  } finally {
    proto.query = real
  }
  return [...connections.values()]
}

type Plan = {
  'Relation Name'?: string
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Join Filter'?: number
  Plans?: Plan[]
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)]

/** The plan of every read that names `table`, replayed as the app role with the same tenant. */
async function plans(connections: Sent[][], table: string): Promise<Plan[]> {
  const found: Plan[] = []
  for (const list of connections) {
    const client = await corePool.connect()
    try {
      for (const { text, values } of list) {
        if (text.includes(table) && /^\s*(select|with)\b/i.test(text) && !/set_config/.test(text)) {
          const { rows } = await client.query(`explain (analyze, format json) ${text}`, values)
          found.push(...nodes((rows[0] as { 'QUERY PLAN': { Plan: Plan }[] })['QUERY PLAN'][0]!.Plan))
        } else if (/^\s*(begin|commit|rollback|set |select set_config)/i.test(text)) await client.query(text, values)
      }
    } finally {
      client.release()
    }
  }
  return found
}

const PRICE_LIST = /from fee_student_charges c\b/
const INVOICE_LIST = /from "fee_invoices" inner join "users"/

test('a visit to /dues runs the price list once and no invoice list (NEW-2648, NEW-2876)', async () => {
  const load = pages.find((p) => p.path === '/dues')!.load
  let data: Record<string, unknown> = {}
  const all = (await sent(async () => { data = (await load(clerk as unknown as Parameters<typeof load>[0], new Request(`https://x/m/fees/dues?termId=${term}`))) as Record<string, unknown> })).flat()
  assert.equal(data.issuedCount, STUDENTS)
  assert.equal(data.defaulters, STUDENTS)
  assert.equal(all.filter((s) => PRICE_LIST.test(s.text)).length, 1)
  assert.equal(all.filter((s) => INVOICE_LIST.test(s.text)).length, 0)
})

/** Rows of the declarations gone through: read and thrown away, over all loops. */
const declarationsRead = (p: Plan[]) =>
  p.filter((n) => n['Relation Name'] === 'academic_student_programs')
    .reduce((sum, n) => sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Join Filter'] ?? 0)) * n['Actual Loops'], 0)

test('the offline list reads the declarations a fixed number of times, not once a payer (NEW-2900)', async () => {
  let students = 0
  const connections = await sent(async () => { students = (await offlinePayers(clerk, [programme])).students.length })
  assert.equal(students, STUDENTS)
  const read = declarationsRead(await plans(connections, 'academic_student_programs'))
  // The price list, the codes, the payers: each once over the college. Five is room for the planner, not for a loop.
  assert.ok(read > 0 && read <= 5 * STUDENTS, `${read} rows of the declarations read for ${STUDENTS} students`)
})

test('the programme codes of a page are those of its students (NEW-2648)', async () => {
  const r = await duesReport(clerk, term, duesPage(new Request('https://x/?n=50'), ''))
  assert.equal(r.rows.length, 50)
  assert.ok(r.rows.every((x) => x.programCode.toLowerCase() === 'btech'))
})

const GROUPS = 6

/** The most often any step reading `table` was run. */
const mostLoops = (p: Plan[], table: string) => Math.max(0, ...p.filter((n) => n['Relation Name'] === table).map((n) => n['Actual Loops']))

test('the charges are chosen once a group of students, not once a student (NEW-2648)', async () => {
  const found = await plans(await sent(() => duesReport(clerk, term, duesPage(new Request('https://x/?n=50'), ''))), 'fee_items')
  for (const table of ['fee_items', 'academic_section_members', 'academic_sections', 'fee_waivers']) {
    const loops = mostLoops(found, table)
    assert.ok(loops >= 1 && loops <= GROUPS, `${table} was read ${loops} times for ${STUDENTS} students in ${GROUPS} groups`)
  }
})

test('the statement that notes what an invoice asks for is not compiled (NEW-2925)', async () => {
  const ids = ((await authDb.execute(sql`select student_id as id from fee_invoices where institution_id = ${tenant} order by 1 limit 500`)).rows as { id: string }[]).map((r) => r.id)
  const undo = new Error('undo')
  const connections = await sent(() => withTenant(tenant, async (tx) => { await noteOwed(tx, term, ids); throw undo }).catch((e) => { if (e !== undo) throw e }))
  const list = connections.find((l) => l.some((s) => /array_append\(i\.owed_dues/.test(s.text)))!
  const client = await corePool.connect()
  let compiled: unknown, jit = ''
  try {
    for (const { text, values } of list) {
      if (/array_append\(i\.owed_dues/.test(text)) {
        jit = ((await client.query('show jit')).rows[0] as { jit: string }).jit
        const { rows } = await client.query(`explain (analyze, format json) ${text}`, values)
        compiled = (rows[0] as { 'QUERY PLAN': { JIT?: unknown }[] })['QUERY PLAN'][0]!.JIT
      } else {
        await client.query(text, values)
        // Every statement of this college is far too cheap to be compiled; a large one passes the limit.
        if (/^\s*begin/i.test(text)) await client.query('set local jit_above_cost = 0')
      }
    }
  } finally {
    client.release()
  }
  assert.equal(jit, 'off')
  assert.equal(compiled, undefined)
})

test('a student\'s own charges of one moment come in the order of their ids (NEW-2926)', async () => {
  const [{ student }] = (await authDb.execute(sql`select student_id as student from fee_invoices where institution_id = ${tenant} order by 1 limit 1`)).rows as [{ student: string }]
  // Written from the last id to the first, as a late-fee run writes many in one moment.
  const ids = [9, 8, 7, 6, 5].map((k) => `${k}0000000-0000-4000-8000-000000000000`)
  for (const id of ids) {
    await authDb.execute(sql`insert into fee_student_charges (id, institution_id, student_id, term_id, label, amount_paise, source_module, source_id, created_at)
      values (${id}::uuid, ${tenant}, ${student}, ${term}::uuid, 'Late', 100, 'fees', ${`late:${id}`}, '2026-02-01')`)
  }
  const lines = await withTenant(tenant, (tx) => chargesFor(tx, student, term))
  assert.deepEqual(lines.map((l) => l.studentChargeId).filter(Boolean), [...ids].sort())
})
