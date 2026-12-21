import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { cohortYearsOf } from './cohort'
import { enrolledOn } from './aishe-2024-25'
import { anyText, hasTable, requireAdmin, type Actor, type Tx } from './common'
import { gapsTable, GAP, type ReturnTable } from './returns'
import { academicYearLabel } from './years'

/**
 * NIRF data capture, "Overall" template for India Rankings 2026 (decision 2183): the tables the records can fill.
 * A programme counts only when its NIRF type is set; the rest are listed in `gaps`.
 */

export const NIRF_TYPES = { UG3: 3, UG4: 4, PG1: 1, PG2: 2, PG3: 3, PGINT: 5 } as const
export type NirfType = keyof typeof NIRF_TYPES
const TYPES = Object.keys(NIRF_TYPES) as NirfType[]

/** The three cohorts a placement table covers: `rankingYear - d - 3` and the two after it. */
export const nirfCohorts = (rankingYear: number, type: NirfType): number[] => {
  const first = rankingYear - NIRF_TYPES[type] - 3
  return [first, first + 1, first + 2]
}

/** Whole rupees from paise, half up. */
const rupees = (paise: number) => Math.floor((paise + 50) / 100)

/** The median of accepted annual pay, in rupees: for an even count, the mean of the middle two, then rounded half up. */
export function medianRupees(paise: number[]): number | null {
  if (!paise.length) return null
  const s = [...paise].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? rupees(s[m]!) : Math.floor((s[m - 1]! + s[m]! + 100) / 200)
}

interface Prog {
  id: string
  code: string
  name: string
  level: string
  type: NirfType
  exitOf: string | null
  exitAfter: number | null
}

/** Light enough to hand over when a programme has no entry: a map of a cert row to its programme. */
interface Cert {
  student_id: string
  program_code: string
  conferred: string
}

export async function nirfReturn(actor: Actor, input: { rankingYear: number }): Promise<ReturnTable[]> {
  const tenant = requireAdmin(actor)
  const R = input.rankingYear
  return withTenant(tenant, async (tx) => {
    const all = (await tx.execute(sql`
      select p.id, p.code, p.name, p.level::text as level, f.nirf_type, p.exit_of_program_id, p.exit_after_terms
        from academic_programs p left join regulator_program_facts f on f.program_id = p.id order by p.code`)).rows as {
      id: string; code: string; name: string; level: string; nirf_type: NirfType | null; exit_of_program_id: string | null; exit_after_terms: number | null
    }[]
    const progs: Prog[] = all.filter((p) => p.nirf_type).map((p) => ({ id: p.id, code: p.code, name: p.name, level: p.level, type: p.nirf_type!, exitOf: p.exit_of_program_id, exitAfter: p.exit_after_terms }))
    const unclassified = all.filter((p) => !p.nirf_type && p.level !== 'school')
    const typeOf = new Map(progs.map((p) => [p.id, p.type]))
    const ofType = (t: NirfType) => progs.filter((p) => p.type === t)

    const intakeRows = (await tx.execute(sql`select program_id, academic_year, sanctioned from regulator_intakes`)).rows as { program_id: string; academic_year: number; sanctioned: number }[]
    const intake = (t: NirfType, year: number) => intakeRows.filter((r) => typeOf.get(r.program_id) === t && r.academic_year === year).reduce((a, r) => a + r.sanctioned, 0)

    const years = [2, 3, 4, 5, 6, 7].map((k) => R - k)
    const sanctioned: ReturnTable = {
      id: 'sanctioned_intake',
      title: 'Sanctioned (approved) intake',
      dcfRef: 'Sanctioned intake',
      columns: ['Programme type', ...years.map(academicYearLabel)],
      rows: TYPES.map((t) => [t, ...years.map((y) => intake(t, y))]),
    }

    // Student strength in the latest academic year, on its reference date.
    const settingsRow = (await tx.execute(sql`select state_code from regulator_settings limit 1`)).rows[0] as { state_code: string | null } | undefined
    const enrolled = (await enrolledOn(tx, `${R - 2}-09-30`)).filter((p) => typeOf.has(p.programId))
    const facts = new Map(
      ((await tx.execute(sql`select student_id, domicile_state from regulator_student_facts where student_id = ${anyText([...new Set(enrolled.map((p) => p.studentId))])}`)).rows as { student_id: string; domicile_state: string | null }[]).map((r) => [r.student_id, r.domicile_state]),
    )
    const strength: ReturnTable = {
      id: 'student_strength',
      title: `Total actual student strength, ${academicYearLabel(R - 2)}`,
      dcfRef: 'Student strength',
      columns: ['Programme type', 'Male', 'Female', 'Total', 'Within state', 'Outside state', 'Outside country', 'Economically backward (EWS)', 'Socially challenged (SC, ST, OBC)', 'Fee reimbursed by government', 'Fee reimbursed by institution', 'Fee reimbursed by private bodies', 'No fee reimbursement'],
      rows: TYPES.map((t) => {
        const list = enrolled.filter((p) => typeOf.get(p.programId) === t)
        const within = list.filter((p) => p.nationality === 'IN' && facts.get(p.studentId) && facts.get(p.studentId) === settingsRow?.state_code).length
        const abroad = list.filter((p) => p.nationality !== 'IN').length
        const known = list.filter((p) => p.nationality === 'IN' && facts.get(p.studentId)).length
        return [
          t, list.filter((p) => p.gender === 'M').length, list.filter((p) => p.gender === 'F').length, list.length,
          within, known - within, abroad,
          list.filter((p) => p.category === 'ews').length, list.filter((p) => ['sc', 'st', 'obc'].includes(p.category ?? '')).length,
          GAP, GAP, GAP, GAP,
        ]
      }),
    }

    // First-year admitted: primary declarations of each type whose cohort year is the cohort.
    const decls = (await tx.execute(sql`select student_id, program_id from academic_student_programs where is_primary`)).rows as { student_id: string; program_id: string }[]
    const declCohorts = await cohortYearsOf(tx, [...new Set(decls.map((x) => x.student_id))])
    const admitted = new Map<string, number>()
    for (const x of decls) {
      const t = typeOf.get(x.program_id)
      const c = declCohorts.get(`${x.student_id}:${x.program_id}`)
      if (t && c !== undefined) admitted.set(`${t}:${c}`, (admitted.get(`${t}:${c}`) ?? 0) + 1)
    }

    // Certificates, placement, progressions: from the soft providers.
    const haveCerts = await hasTable(tx, 'ceremony_certificates')
    const certs: Cert[] = haveCerts
      ? ((await tx.execute(sql`select student_id, program_code, conferred_on::text as conferred from ceremony_certificates where docstatus = 'submitted'`)).rows as unknown as Cert[])
      : []
    const havePlacement = await hasTable(tx, 'placement_offers')
    const accepted = havePlacement
      ? ((await tx.execute(sql`select student_id, annual_paise::float8 as paise from placement_offers where status = 'accepted'`)).rows as { student_id: string; paise: number }[])
      : []
    const higher = new Set(((await tx.execute(sql`select distinct student_id from regulator_progressions where kind = 'higher_studies'`)).rows as { student_id: string }[]).map((r) => r.student_id))
    const byCode = new Map(progs.map((p) => [p.code, p]))
    const cohortMap = await cohortYearsOf(tx, [...new Set(certs.map((c) => c.student_id))])

    const placement: ReturnTable[] = TYPES.map((t) => {
      const d = NIRF_TYPES[t]
      const rows = nirfCohorts(R, t).map((cohort) => {
        const grads = certs.filter((c) => {
          const p = byCode.get(c.program_code)
          return p?.type === t && !p.exitOf && cohortMap.get(`${c.student_id}:${p.id}`) === cohort && c.conferred <= `${cohort + d}-07-31`
        })
        const ids = new Set(grads.map((g) => g.student_id))
        const pay = accepted.filter((a) => ids.has(a.student_id))
        return [
          academicYearLabel(cohort), intake(t, cohort), admitted.get(`${t}:${cohort}`) ?? 0, GAP,
          haveCerts ? ids.size : GAP,
          havePlacement && haveCerts ? new Set(pay.map((a) => a.student_id)).size : GAP,
          havePlacement && haveCerts ? (medianRupees(pay.map((a) => a.paise)) ?? 0) : GAP,
          haveCerts ? [...ids].filter((x) => higher.has(x)).length : GAP,
        ] as (string | number)[]
      })
      return {
        id: `placement_${t}`,
        title: `Placement and higher studies, ${t}`,
        dcfRef: 'Placement and higher studies',
        columns: ['Admission year', 'First-year intake', 'First-year admitted', 'Lateral entry', 'Graduating in minimum time', 'Placed', 'Median salary (rupees a year)', 'Higher studies'],
        rows,
      }
    })

    // UG3 and UG4 exits: certificates of exit programmes by the term they exit after, beside the parent degrees.
    const exitRows = (['UG3', 'UG4'] as const).map((t) => {
      const count = (f: (p: Prog) => boolean) => (haveCerts ? certs.filter((c) => { const p = byCode.get(c.program_code); return !!p && f(p) }).length : GAP)
      const parentOf = (p: Prog) => (p.exitOf ? progs.find((x) => x.id === p.exitOf)?.type : undefined)
      return [t, count((p) => parentOf(p) === t && p.exitAfter === 2), count((p) => parentOf(p) === t && p.exitAfter === 4), count((p) => parentOf(p) === t && p.exitAfter === 6), count((p) => p.type === t && !p.exitOf)]
    })
    const exits: ReturnTable = {
      id: 'exits_UG3_UG4',
      title: 'Students exiting UG3 and UG4 programmes with a certificate or diploma',
      dcfRef: 'Exit awards',
      columns: ['Programme type', 'Certificate (exit after 2 terms)', 'Diploma (exit after 4 terms)', 'Exit after 6 terms', 'Degrees of the parent programme'],
      rows: exitRows,
    }

    // PhD: students on the rolls on the reference date, and doctorates awarded per year.
    const phdIds = (await tx.execute(sql`select count(*)::int as n from academic_student_programs sp join academic_programs p on p.id = sp.program_id
       where p.level = 'doctoral' and sp.is_primary and sp.declared_on <= ${`${R - 2}-09-30`}::date and (sp.ended_on is null or sp.ended_on > ${`${R - 2}-09-30`}::date)`)).rows[0] as { n: number }
    const doctoral = new Set(all.filter((p) => p.level === 'doctoral').map((p) => p.code))
    const awarded = (y: number) => (haveCerts ? certs.filter((c) => doctoral.has(c.program_code) && Number(c.conferred.slice(0, 4)) - (Number(c.conferred.slice(5, 7)) >= 6 ? 0 : 1) === y).length : GAP)
    const phd: ReturnTable = {
      id: 'phd',
      title: 'Ph.D. students',
      dcfRef: 'Ph.D. students',
      columns: ['Full time', 'Part time', ...[2, 3, 4].map((k) => `Graduated ${academicYearLabel(R - k)}`)],
      rows: [[phdIds.n, GAP, ...[2, 3, 4].map((k) => awarded(R - k))]],
    }

    return [sanctioned, strength, ...placement, exits, phd, ...(await money(tx, R)), await faculty(tx), gapsTable([
      ...unclassified.map((p) => [`Programme ${p.code} has no NIRF type`, 'Set it under Returns, Programmes'] as [string, string]),
      ['Lateral entry, fee reimbursement and part-time Ph.D.', 'Admissions and accounts office'],
      ['IPR, research, consultancy and the other DCS sections', 'Research office'],
      ['Faculty age', 'Human resources office'],
    ])]
  })
}

const FY_COLS = (R: number) => [2, 3, 4].map((k) => R - k)

/** Capital and operational expenditure: debit less credit of the lines on accounts tagged with each head, by financial year. */
async function money(tx: Tx, R: number): Promise<ReturnTable[]> {
  const present = (await hasTable(tx, 'finance_journal_lines')) && (await hasTable(tx, 'finance_accounts'))
  const years = FY_COLS(R)
  const out: ReturnTable[] = []
  for (const [id, title, prefix] of [['capital_expenditure', 'Capital expenditure', 'capex_'], ['operational_expenditure', 'Operational expenditure', 'opex_']] as const) {
    const columns = ['Head', ...years.map(academicYearLabel)]
    if (!present) {
      out.push({ id, title, dcfRef: title, columns, rows: [['all heads', ...years.map(() => GAP)]] })
      continue
    }
    const rows = (await tx.execute(sql`
      select h.head, extract(year from e.posting_date)::int - (extract(month from e.posting_date)::int < 4)::int as fy, sum(l.debit_paise - l.credit_paise)::float8 as paise
        from regulator_account_heads h
        join finance_journal_lines l on l.account_id = h.account_id
        join finance_journal_entries e on e.id = l.entry_id
       where h.head like ${prefix + '%'} group by 1, 2`)).rows as { head: string; fy: number; paise: number }[]
    const heads = [...new Set(rows.map((r) => r.head))].sort()
    out.push({ id, title, dcfRef: title, columns, rows: heads.map((h) => [h, ...years.map((y) => rupees(rows.find((r) => r.head === h && r.fy === y)?.paise ?? 0))]) })
  }
  return out
}

async function faculty(tx: Tx): Promise<ReturnTable> {
  const columns = ['Name', 'Designation', 'Gender', 'Highest qualification', 'Joined on', 'Currently working', 'Age']
  if (!(await hasTable(tx, 'hr_staff'))) return { id: 'faculty', title: 'Faculty details', dcfRef: 'Faculty details', columns, rows: [] }
  const rows = (await tx.execute(sql`
    select s.name, s.designation, f.gender, f.highest_qualification, s.joined_on::text as joined, (s.left_on is null) as working
      from hr_staff s join regulator_staff_facts f on f.staff_id = s.id where f.is_teaching order by s.name`)).rows as {
    name: string; designation: string; gender: string | null; highest_qualification: string | null; joined: string; working: boolean
  }[]
  return { id: 'faculty', title: 'Faculty details', dcfRef: 'Faculty details', columns, rows: rows.map((r) => [r.name, r.designation, r.gender ?? GAP, r.highest_qualification ?? GAP, r.joined, r.working ? 'Yes' : 'No', GAP]) }
}
