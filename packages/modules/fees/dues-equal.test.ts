import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql, type SQL } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { localToday } from '@campusos/module-finance/api'
import { cursorColumn, finishPage, keyset, orderKeys, searchAny, type PageRequest, type SortSpec } from '@campusos/module-framework'
import { createFeeItem, duesPage, duesReport, type Actor } from './api'
import { postedSql } from './api/books'
import { priceListSql } from './api/enrolment'

/**
 * NEW-2648 part A: the price list and the dues report are rewritten, and nobody's amount, the order of the
 * list and no total may change. The old statements are kept here, word for word, and compared with the new
 * ones on a college that holds every case in which two students of one group could differ.
 */

// The price list as it stood at 0ea2a616.
function oldPriceList(termId: string, studentIds: string[] | null): SQL {
  const only = (col: SQL) => (studentIds ? sql` and ${col} = any(array[${sql.join(studentIds.map((i) => sql`${i}`), sql`, `)}]::text[])` : sql``)
  return sql`
    select e.student_id, f.id as fee_item_id, null::uuid as student_charge_id, f.amount_paise::bigint as charged,
           w.id as waiver_id, greatest(coalesce(w.amount_paise - w.posted_paise, 0), 0)::bigint as unposted_waived,
           coalesce(w.amount_paise, 0)::bigint as waived, (f.due_on at time zone 'UTC')::date as due_on
      from (select distinct on (sp.student_id, sp.program_id) sp.student_id, sp.program_id,
                   coalesce((select max(s.admission_year) from academic_section_members m
                               join academic_sections s on s.id = m.section_id
                              where m.user_id = sp.student_id and s.program_id = sp.program_id),
                            extract(year from sp.declared_on)::int) as batch
              from academic_student_programs sp join academic_terms t on t.id = ${termId}::uuid
             where sp.declared_on <= t.ends_on
               and (sp.ended_on is null or sp.ended_on > t.starts_on)
               and (sp.ended_on is null or sp.ended_on > sp.declared_on)${only(sql`sp.student_id`)}
             order by sp.student_id, sp.program_id, sp.declared_on desc) e
      left join academic_student_profiles sp2 on sp2.student_id = e.student_id
      join lateral (
        select distinct on (fi.label) fi.id, fi.amount_paise, fi.due_on
          from fee_items fi
         where fi.program_id = e.program_id and fi.term_id = ${termId}::uuid
           and (fi.admission_year is null or fi.admission_year = e.batch)
           and (fi.category is null or fi.category = coalesce(sp2.category, 'general'))
         order by fi.label, (fi.category is not null) desc, (fi.admission_year is not null) desc) f on true
      left join fee_waivers w on w.fee_item_id = f.id and w.student_id = e.student_id
    union all
    select c.student_id, null::uuid, c.id, c.amount_paise::bigint, null::uuid, 0::bigint, 0::bigint, null::date
      from fee_student_charges c
     where c.term_id = ${termId}::uuid and c.cancelled_at is null${only(sql`c.student_id`)}`
}

// The dues report as it stood at 0ea2a616.
const SORTS: SortSpec = {
  outstanding: { dir: 'desc', keys: [{ sql: sql`d.outstanding_paise`, type: 'bigint' }, { sql: sql`d.student_id`, type: 'text' }] },
  name: { dir: 'asc', keys: [{ sql: sql`coalesce(u.name, u.email, '')`, type: 'text' }, { sql: sql`d.student_id`, type: 'text' }] },
}

async function oldDues(tenant: string, termId: string, page: PageRequest) {
  return withTenant(tenant, async (tx) => {
    const today = await localToday(tx, tenant)
    const cte = sql`
      with posted as (${postedSql({ termId })}),
      listed as (select student_id, sum(charged)::bigint as listed_paise, sum(unposted_waived)::bigint as unposted_paise,
                     coalesce(sum(charged - waived) filter (where due_on is null or due_on < ${today}::date), 0)::bigint as scheduled_paise
                   from (${oldPriceList(termId, null)}) l group by student_id),
      d as (
        select coalesce(p.student_id, l.student_id) as student_id,
               coalesce(p.credited_paise, 0) as credited_paise,
               coalesce(p.invoiced_paise, 0) - coalesce(p.waived_paise, 0) - coalesce(p.credited_paise, 0) as payable_paise,
               coalesce(p.paid_paise, 0) - coalesce(p.refunded_paise, 0) as paid_paise,
               coalesce(p.refunded_paise, 0) as refunded_paise,
               coalesce(p.unreconciled_paise, 0) as unreconciled_paise,
               greatest(coalesce(p.balance_paise, 0), 0) as outstanding_paise,
               greatest(-coalesce(p.balance_paise, 0), 0) as overpaid_paise,
               greatest(coalesce(l.listed_paise, 0) - coalesce(l.unposted_paise, 0) - coalesce(p.invoiced_paise, 0), 0) as not_yet_invoiced_paise,
               greatest(0, least(coalesce(p.invoiced_paise, 0) - coalesce(p.waived_paise, 0), coalesce(l.scheduled_paise, 0))
                           - coalesce(p.credited_paise, 0) - (coalesce(p.paid_paise, 0) - coalesce(p.refunded_paise, 0)))::bigint as overdue_paise
          from posted p full join listed l on l.student_id = p.student_id)`
    const shown = sql`(d.payable_paise <> 0 or d.paid_paise <> 0 or d.not_yet_invoiced_paise <> 0)`
    const search = searchAny(page.q, [sql`u.name`, sql`u.email`])
    const where = search ? sql`${shown} and ${search}` : shown
    const keys = SORTS[page.sort]!.keys
    const next = keyset(keys, page)
    const rows = (await tx.execute(sql`${cte}
      select d.*, u.name as student_name, u.email as student_email,
         coalesce((select string_agg(distinct pr.code, ', ' order by pr.code)
                     from academic_student_programs sp
                     join academic_programs pr on pr.id = sp.program_id
                     join academic_terms t on t.id = ${termId}::uuid
                    where sp.student_id = d.student_id and sp.declared_on <= t.ends_on
                      and (sp.ended_on is null or sp.ended_on > t.starts_on)
                      and (sp.ended_on is null or sp.ended_on > sp.declared_on)), '—') as program_code,
         ${cursorColumn(keys)} as _cursor
       from d join users u on u.id = d.student_id
      where ${where}${next ? sql` and ${next}` : sql``}
      order by ${sql.join(orderKeys(keys, page.dir), sql`, `)}
      limit ${page.limit + 1}`)).rows as Record<string, unknown>[]
    const [sum] = (await tx.execute(sql`${cte}
      select count(*)::int as total,
             coalesce(sum(d.outstanding_paise), 0)::bigint as outstanding,
             count(*) filter (where d.outstanding_paise > 0)::int as defaulters,
             coalesce(sum(d.not_yet_invoiced_paise), 0)::bigint as nyi,
             count(*) filter (where d.not_yet_invoiced_paise > 0)::int as nyi_count,
             coalesce(sum(d.overdue_paise), 0)::bigint as overdue,
             count(*) filter (where d.overdue_paise > 0)::int as overdue_count
        from d join users u on u.id = d.student_id
       where ${where}`)).rows as Record<string, unknown>[]
    const mapped = rows.map((r) => ({
      studentId: String(r.student_id),
      studentName: (r.student_name as string | null) ?? null,
      studentEmail: (r.student_email as string | null) ?? null,
      programCode: String(r.program_code),
      creditedPaise: Number(r.credited_paise),
      payablePaise: Number(r.payable_paise),
      paidPaise: Number(r.paid_paise),
      refundedPaise: Number(r.refunded_paise),
      unreconciledPaise: Number(r.unreconciled_paise),
      outstandingPaise: Number(r.outstanding_paise),
      overpaidPaise: Number(r.overpaid_paise),
      notYetInvoicedPaise: Number(r.not_yet_invoiced_paise),
      overduePaise: Number(r.overdue_paise),
      _cursor: r._cursor as string[],
    }))
    return {
      totalOutstandingPaise: Number(sum!.outstanding),
      defaulterCount: Number(sum!.defaulters),
      notYetInvoicedPaise: Number(sum!.nyi),
      notYetInvoicedCount: Number(sum!.nyi_count),
      totalOverduePaise: Number(sum!.overdue),
      overdueCount: Number(sum!.overdue_count),
      ...finishPage(mapped, page, Number(sum!.total)),
    }
  })
}

// --- the college -----------------------------------------------------------

const SLUG = 'fees-equal-'
let tenant = ''
let clerk: Actor
let term = ''
let term2 = ''
const ids: Record<string, string> = {}

after(async () => { await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`)) })

const run = async (q: SQL) => (await authDb.execute(q)).rows as Record<string, unknown>[]
const one = async (q: SQL) => String((await run(q))[0]!.id)

before(async () => {
  const tag = `${SLUG}1`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Equal College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  tenant = i!.id
  const people = await authDb.insert(users).values((['institution_admin', 'accounts_staff'] as const).map((role, k) => ({ email: `o${k}@${tag}.test`, institutionId: tenant, role, name: `Office ${k}` }))).returning({ id: users.id })
  const admin: Actor = { id: people[0]!.id, email: `o0@${tag}.test`, role: 'institution_admin', institutionId: tenant }
  clerk = { id: people[1]!.id, email: `o1@${tag}.test`, role: 'accounts_staff', institutionId: tenant }

  const dept = await academic.createDepartment(admin, { code: 'cse', name: 'CSE' })
  const programme = async (code: string) => (await academic.createProgram(admin, { departmentId: dept.id, code, name: code, level: 'undergraduate', durationTerms: 8 })).id
  const p1 = await programme('btech')
  const p2 = await programme('mtech')
  const p3 = await programme('bsc') // no section at all
  term = (await academic.createTerm(admin, { code: 't1', name: 'Sem 1', startsOn: '2026-01-05', endsOn: '2026-05-30' })).id
  term2 = (await academic.createTerm(admin, { code: 't2', name: 'Sem 2', startsOn: '2026-07-01', endsOn: '2026-12-15' })).id

  const item = async (programId: string, label: string, amount: string, more: Record<string, unknown> = {}, termId = term) =>
    (await createFeeItem(admin, { programId, termId, label, amount, ...more })).id
  const past = '2026-01-20'
  const future = '2099-01-01'
  const tuition = await item(p1, 'Tuition', '40000', { dueOn: past })
  const tuition2024 = await item(p1, 'Tuition', '45000', { dueOn: past, admissionYear: 2024 })
  await item(p1, 'Tuition', '10000', { dueOn: past, category: 'sc' })
  await item(p1, 'Tuition', '5000', { dueOn: past, admissionYear: 2024, category: 'sc' })
  await item(p1, 'Union', '300')
  await item(p1, 'Union', '400', { category: 'general' })
  await item(p1, 'Library', '2000', { dueOn: future })
  await item(p2, 'Tuition', '60000', { dueOn: past })
  await item(p2, 'Tuition', '61000', { dueOn: past, admissionYear: 2023 })
  await item(p3, 'Tuition', '10000', { dueOn: future })
  await item(p1, 'Tuition', '41000', { dueOn: past }, term2)
  await item(p2, 'Tuition', '62000', {}, term2)

  const section = (programId: string, year: number) => one(sql`insert into academic_sections (institution_id, program_id, label, admission_year) values (${tenant}, ${programId}::uuid, ${'S' + year}, ${year}) returning id`)
  const s1y24 = await section(p1, 2024)
  const s1y25 = await section(p1, 2025)
  const s2y23 = await section(p2, 2023)

  type Declared = [programId: string, declaredOn?: string, endedOn?: string]
  const student = async (key: string, o: { in?: Declared[]; sections?: string[]; category?: string | null; profile?: boolean }) => {
    const id = `${tag}-${key}`
    ids[key] = id
    await run(sql`insert into users (id, email, institution_id, role, name) values (${id}, ${`${key}@${tag}.test`}, ${tenant}, 'student', ${`Student ${key}`})`)
    let primary = true // one live primary programme each
    for (const [programId, declaredOn = '2025-07-01', endedOn] of o.in ?? []) {
      await run(sql`insert into academic_student_programs (institution_id, student_id, program_id, declared_on, ended_on, status, is_primary) values (${tenant}, ${id}, ${programId}::uuid, ${declaredOn}, ${endedOn ?? null}, ${endedOn ? 'withdrawn' : 'active'}, ${primary || endedOn !== undefined})`)
      if (endedOn === undefined) primary = false
    }
    for (const s of o.sections ?? []) await run(sql`insert into academic_section_members (institution_id, section_id, user_id) values (${tenant}, ${s}::uuid, ${id})`)
    if (o.profile || o.category !== undefined) await run(sql`insert into academic_student_profiles (student_id, institution_id, category) values (${id}, ${tenant}, ${o.category ?? null})`)
  }
  await student('plain', { in: [[p1]], sections: [s1y25] })
  await student('batch24sc', { in: [[p1]], sections: [s1y24], category: 'sc' })
  await student('sc25', { in: [[p1]], sections: [s1y25], category: 'sc' })
  await student('nosection', { in: [[p1, '2024-07-01']], category: null })
  await student('generalprofile', { in: [[p1]], sections: [s1y24], category: 'general' })
  await student('obc', { in: [[p1]], sections: [s1y24], category: 'obc' })
  await student('othersection', { in: [[p1, '2024-07-01']], sections: [s2y23] })
  await student('twoyears', { in: [[p1]], sections: [s1y24, s1y25] })
  await student('twoprogrammes', { in: [[p1], [p2]], sections: [s1y24, s2y23] })
  await student('transfer', { in: [[p1, '2025-07-01', '2026-02-15'], [p2, '2026-02-15']], sections: [s1y25] })
  await student('cameback', { in: [[p1, '2025-07-01', '2026-02-01'], [p1, '2026-03-01']] })
  // No section, so the latest declaration alone says which batch, and with it the price (NEW-2927).
  await student('camebacknewbatch', { in: [[p1, '2024-07-01', '2026-02-01'], [p1, '2026-03-01']] })
  await student('camebackolder', { in: [[p1, '2024-07-01', '2025-06-01'], [p1, '2025-08-01']] })
  await student('endedbefore', { in: [[p1, '2025-07-01', '2025-12-01']] })
  await student('sameday', { in: [[p1, '2026-02-01', '2026-02-01']] })
  await student('later', { in: [[p1, '2026-06-15']] })
  await student('midyear', { in: [[p1, '2026-03-01']], sections: [s1y25] })
  await student('left', { in: [[p1, '2025-07-01', '2026-03-01']], sections: [s1y25] })
  await student('gone', { in: [[p1, '2025-07-01', '2025-12-01']] }) // only an invoice keeps them on the list
  await student('nodeclaration', { sections: [s1y25] })
  await student('bsc', { in: [[p3]] })
  await student('waiverfresh', { in: [[p1]], sections: [s1y25] })
  await student('waiverpart', { in: [[p1]], sections: [s1y25] })
  await student('waiverfull', { in: [[p1]], sections: [s1y24] })
  await student('waiverotherline', { in: [[p1]], sections: [s1y25] })
  await student('award', { in: [[p1]], sections: [s1y25] })
  await student('revoked', { in: [[p1]], sections: [s1y25] })
  await student('dropped', { in: [[p1]], sections: [s1y25] })
  await student('charged', { in: [[p1]], sections: [s1y25] })
  await student('chargeonly', {})
  await student('credited', { in: [[p1]], sections: [s1y25] })
  await student('voidedreceipt', { in: [[p1]], sections: [s1y25] })
  await student('bounced', { in: [[p1]], sections: [s1y25] })
  await student('refunded', { in: [[p1]], sections: [s1y25] })
  await student('advance', { in: [[p1]], sections: [s1y25] })
  await student('cleared', { in: [[p1]], sections: [s1y25] })
  await student('voidinvoice', { in: [[p1]], sections: [s1y25] })
  await student('paidnotinvoiced', { in: [[p1]], sections: [s1y25] })

  const waiver = (who: string, itemId: string, amount: number, posted: number) =>
    run(sql`insert into fee_waivers (institution_id, student_id, fee_item_id, amount_paise, posted_paise, reason) values (${tenant}, ${ids[who]!}, ${itemId}::uuid, ${amount}, ${posted}, 'test waiver')`)
  await waiver('waiverfresh', tuition, 500_000, 0)
  await waiver('waiverpart', tuition, 500_000, 200_000)
  await waiver('waiverfull', tuition2024, 500_000, 500_000)
  await waiver('waiverotherline', tuition2024, 500_000, 0) // a 2025 student is not charged this line

  const invoice = (who: string, paise: number, t = term, voided = false) =>
    one(sql`insert into fee_invoices (institution_id, student_id, term_id, charged_paise, voided_at, void_reason)
      values (${tenant}, ${ids[who]!}, ${t}::uuid, ${paise}, ${voided ? sql`now()` : null}, ${voided ? 'issued in error' : null}) returning id`)
  const billed = ['plain', 'batch24sc', 'twoprogrammes', 'gone', 'left', 'waiverpart', 'waiverfull', 'award', 'revoked', 'dropped', 'charged', 'credited', 'voidedreceipt', 'bounced', 'refunded', 'advance', 'cleared']
  const invoices: Record<string, string> = {}
  for (const who of billed) invoices[who] = await invoice(who, 4_000_000)
  await invoice('voidinvoice', 4_000_000, term, true)
  await invoice('plain', 4_100_000, term2)

  let receipt = 0
  const pay = (who: string, paise: number, o: { status?: 'voided' | 'bounced'; reconciled?: boolean; t?: string } = {}) =>
    one(sql`insert into fee_payments (institution_id, student_id, term_id, amount_paise, method, receipt_no, status, voided_at, void_reason, bounced_on, reconciled_at)
      values (${tenant}, ${ids[who]!}, ${o.t ?? term}::uuid, ${paise}, ${o.status === 'bounced' ? 'cheque' : 'cash'}, ${`R-${++receipt}`}, ${o.status ?? 'live'},
              ${o.status ? sql`now()` : null}, ${o.status ? 'test correction' : null}, ${o.status === 'bounced' ? '2026-02-02' : null}, ${o.reconciled ? sql`now()` : null}) returning id`)
  await pay('plain', 1_000_000)
  await pay('voidedreceipt', 1_000_000, { status: 'voided' })
  await pay('bounced', 1_000_000, { status: 'bounced' })
  const refunded = await pay('refunded', 2_000_000)
  await run(sql`insert into fee_refunds (institution_id, payment_id, amount_paise, method, reason) values (${tenant}, ${refunded}::uuid, 500000, 'cash', 'test refund')`)
  await pay('advance', 9_900_000)
  await pay('cleared', 4_000_000, { reconciled: true })
  await pay('paidnotinvoiced', 700_000)

  const scholarship = await one(sql`insert into fee_scholarships (institution_id, code, name, kind, basis, amount_paise) values (${tenant}, 'M', 'Merit', 'merit', 'fixed', 100000) returning id`)
  await run(sql`insert into fee_scholarship_awards (institution_id, scholarship_id, student_id, term_id, amount_paise) values (${tenant}, ${scholarship}::uuid, ${ids.award!}, ${term}::uuid, 100000)`)
  await run(sql`insert into fee_scholarship_awards (institution_id, scholarship_id, student_id, term_id, amount_paise, status, revoked_reason) values (${tenant}, ${scholarship}::uuid, ${ids.revoked!}, ${term}::uuid, 100000, 'revoked', 'test revoke')`)
  await run(sql`insert into fee_drop_credits (institution_id, student_id, term_id, offering_id, credits_dropped, effective_on, refund_bps, amount_paise) values (${tenant}, ${ids.dropped!}, ${term}::uuid, gen_random_uuid(), 3, '2026-02-01', 5000, 250000)`)

  const charge = (who: string, label: string, paise: number, o: { module?: string; cancelled?: boolean } = {}) =>
    one(sql`insert into fee_student_charges (institution_id, student_id, term_id, label, amount_paise, source_module, source_id, cancelled_at, cancel_reason)
      values (${tenant}, ${ids[who]!}, ${term}::uuid, ${label}, ${paise}, ${o.module ?? 'fees'}, ${`${label}:${who}`}, ${o.cancelled ? sql`now()` : null}, ${o.cancelled ? 'test cancel' : null}) returning id`)
  await charge('charged', 'Backlog paper', 150_000)
  await charge('charged', 'Room', 900_000, { module: 'hostel' })
  await charge('charged', 'Bus', 300_000, { module: 'transport' })
  await charge('charged', 'Struck', 111_100, { cancelled: true })
  await charge('chargeonly', 'Backlog paper', 150_000)
  const credited = await charge('credited', 'Room', 900_000, { module: 'hostel' })
  await run(sql`update fee_student_charges set invoiced_at = now() where id = ${credited}::uuid`)
  await run(sql`insert into fee_invoice_student_charges (institution_id, invoice_id, charge_id) values (${tenant}, ${invoices.credited!}::uuid, ${credited}::uuid)`)
  await run(sql`insert into fee_charge_credit_notes (institution_id, invoice_id, charge_id, student_id, term_id, amount_paise, reason, posting_date)
    values (${tenant}, ${invoices.credited!}::uuid, ${credited}::uuid, ${ids.credited!}, ${term}::uuid, 200000, 'mess rebate', '2026-02-10')`)
})

const lines = (q: SQL) => withTenant(tenant, async (tx) => (await tx.execute(q)).rows)

/** Rows only the old list has and rows only the new one has; both must be none. */
async function differences(termId: string, studentIds: string[] | null) {
  const count = async (a: SQL, b: SQL) => Number(((await lines(sql`select count(*)::int as n from ((select * from (${a}) a) except all (select * from (${b}) b)) x`))[0] as { n: number }).n)
  const before = oldPriceList(termId, studentIds)
  const now = priceListSql(termId, studentIds)
  return [await count(before, now), await count(now, before)]
}

test('the price list is the old one, row for row: whole term, one student, a chunk, nobody (NEW-2648)', async () => {
  for (const termId of [term, term2]) {
    assert.deepEqual(await differences(termId, null), [0, 0])
    const all = Object.values(ids)
    for (const id of all) assert.deepEqual(await differences(termId, [id]), [0, 0], id)
    for (let i = 0; i < all.length; i += 7) assert.deepEqual(await differences(termId, all.slice(i, i + 7)), [0, 0])
    assert.deepEqual(await differences(termId, []), [0, 0])
    // The bare statement, as the issue run sends it.
    const sorted = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort()
    assert.deepEqual(sorted(await lines(priceListSql(termId, all))), sorted(await lines(oldPriceList(termId, all))))
  }
  assert.ok((await lines(oldPriceList(term, null))).length > 50, 'the college is priced')
})

async function same(termId: string, page: PageRequest) {
  const { termCode, ...now } = await duesReport(clerk, termId, page)
  assert.equal(termCode, termId === term ? 'T1' : 'T2')
  const before = await oldDues(tenant, termId, page)
  assert.deepEqual(now, before, JSON.stringify(page))
  return now
}

test('the dues report gives the old rows, order, pages and totals (NEW-2648)', async () => {
  for (const termId of [term, term2]) {
    for (const sort of ['outstanding', 'name']) {
      for (const dir of ['asc', 'desc']) {
        for (const q of ['', 'waiver', 'nobody-at-all']) {
          let after = ''
          const seen: string[] = []
          let total: number
          do {
            const page = duesPage(new Request(`https://x/?n=5&sort=${sort}&dir=${dir}&q=${q}${after ? `&after=${after}` : ''}`), '')
            const r = await same(termId, page)
            seen.push(...r.rows.map((x) => x.studentId))
            total = r.total
            after = r.next ?? ''
          } while (after)
          assert.equal(seen.length, total, 'each once')
          assert.equal(new Set(seen).size, total)
        }
      }
    }
    // An empty page still brings the totals.
    const beyond = await same(termId, { ...duesPage(new Request('https://x/?n=5'), ''), after: ['-1', ''] })
    assert.equal(beyond.rows.length, 0)
    assert.ok(beyond.total > 0 && beyond.totalOutstandingPaise > 0)
    await same(termId, { ...duesPage(new Request('https://x/?sort=name'), ''), after: ['zzzz', ''] })
    await same(termId, { ...duesPage(new Request('https://x/'), ''), limit: 20_000 })
  }
})
