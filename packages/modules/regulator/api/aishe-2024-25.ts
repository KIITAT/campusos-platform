import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { cohortYearsOf } from './cohort'
import { hasTable, requireAdmin, type Actor, type Tx } from './common'
import { addToGrid, gapsTable, gridColumns, GAP, inRowKind, newGrid, ROW_KINDS, type ReturnTable } from './returns'

/**
 * AISHE DCF-1 (University Form), survey year 2024-25 (decision 2182): the blocks the records can fill. Data is entered
 * on the AISHE web DCF, so these are tables labelled with the DCF's block names, one CSV each.
 */

/** The 23 disciplines of DCF-1 question 16 (pp. 3-4). */
export const DISCIPLINES = [
  'General (Multi-Disciplinary)',
  'Agriculture & Allied Disciplines',
  'Arts/Humanities/Social Sciences',
  'Ayurveda/Yoga/Unani/Siddha/Homeopathy(AYUSH)',
  'Business Administration/Commerce/Management/Finance',
  'Education/Teachers Training',
  'Engineering/Technology/Architecture/Design',
  'Fine Arts/Performing Arts/Visual Arts/Applied Arts',
  'Hotel Management/Hosptality/Tourism/Travel',
  'Indian and Foreign Languages',
  'IT & Computer Application',
  'Journalism/Mass Communication/Media',
  'Law',
  'Library & Information Sciences',
  'Medicine & Surgery/Dental',
  'Nursing and Paramedical',
  'Pharmacy',
  'Rehabilitation Sciences',
  'Sanskrit Sounding Degrees',
  'Science',
  'Sports Sciences',
  'Vocational Education',
  'Others',
] as const

export interface Person {
  studentId: string
  programId: string
  category: string | null
  gender: string | null
  religion: string | null
  pwbd: boolean
  nationality: string
}

export interface Prog {
  id: string
  code: string
  name: string
  level: string
  duration: number
  aisheLevel: string | null
  discipline: number | null
  mode: string
}

const disciplineName = (n: number | null) => (n && DISCIPLINES[n - 1] ? DISCIPLINES[n - 1]! : GAP)

/** Students whose primary declaration on `asOn` is a programme, with the facts the grids need. */
export async function enrolledOn(tx: Tx, asOn: string): Promise<Person[]> {
  const r = await tx.execute(sql`
    select sp.student_id, sp.program_id, p.category, f.gender, f.religion, coalesce(f.pwbd, false) as pwbd, coalesce(f.nationality, 'IN') as nationality
      from academic_student_programs sp
      left join academic_student_profiles p on p.student_id = sp.student_id
      left join regulator_student_facts f on f.student_id = sp.student_id
     where sp.is_primary and sp.declared_on <= ${asOn}::date and (sp.ended_on is null or sp.ended_on > ${asOn}::date)`)
  return (r.rows as { student_id: string; program_id: string; category: string | null; gender: string | null; religion: string | null; pwbd: boolean; nationality: string }[]).map((x) => ({
    studentId: x.student_id,
    programId: x.program_id,
    category: x.category,
    gender: x.gender,
    religion: x.religion,
    pwbd: x.pwbd,
    nationality: x.nationality,
  }))
}

export async function programmes(tx: Tx): Promise<Prog[]> {
  const r = await tx.execute(sql`
    select p.id, p.code, p.name, p.level::text as level, p.duration_terms, f.aishe_level, f.discipline, coalesce(f.mode, 'regular') as mode
      from academic_programs p left join regulator_program_facts f on f.program_id = p.id
     where p.level <> 'school' order by p.code`)
  return (r.rows as { id: string; code: string; name: string; level: string; duration_terms: number; aishe_level: string | null; discipline: number | null; mode: string }[]).map((x) => ({
    id: x.id, code: x.code, name: x.name, level: x.level, duration: Math.ceil(x.duration_terms / 2), aisheLevel: x.aishe_level, discipline: x.discipline, mode: x.mode,
  }))
}

/** The academic year of a term, in SQL (decision 2180). */
const TERM_YEAR = sql`(extract(year from t.starts_on)::int - (extract(month from t.starts_on)::int < 6)::int)`

export async function aisheReturn(actor: Actor, input: { surveyYear: number; asOn?: string }): Promise<ReturnTable[]> {
  const tenant = requireAdmin(actor)
  const { surveyYear } = input
  const asOn = input.asOn ?? `${surveyYear}-09-30`
  return withTenant(tenant, async (tx) => {
    const progs = await programmes(tx)
    const byId = new Map(progs.map((p) => [p.id, p]))
    const intakes = new Map(
      ((await tx.execute(sql`select program_id, sanctioned from regulator_intakes where academic_year = ${surveyYear}`)).rows as { program_id: string; sanctioned: number }[]).map((r) => [r.program_id, r.sanctioned]),
    )
    const people = (await enrolledOn(tx, asOn)).filter((p) => byId.has(p.programId))
    const cohorts = await cohortYearsOf(tx, [...new Set(people.map((p) => p.studentId))])

    const programmeTable: ReturnTable = {
      id: 'programmes',
      title: 'Programme details',
      dcfRef: 'Programme details',
      columns: ['Programme code', 'Programme', 'Level', 'Discipline no', 'Discipline', 'Duration (years)', 'Mode', 'Sanctioned intake'],
      rows: progs.map((p) => [p.code, p.name, p.aisheLevel ?? GAP, p.discipline ?? GAP, disciplineName(p.discipline), p.duration, p.mode, intakes.get(p.id) ?? GAP]),
    }

    // Enrolment: programme x year of study x row kind, each a category by gender grid.
    const enrol = new Map<string, number[]>()
    const keyOf = (p: Prog, year: string, kind: string) => `${p.id}|${year}|${kind}`
    for (const person of people) {
      const p = byId.get(person.programId)!
      const c = cohorts.get(`${person.studentId}:${person.programId}`)
      const year = c === undefined ? 'Not known' : String(surveyYear - c + 1)
      for (const kind of ROW_KINDS) {
        if (!inRowKind(kind, person)) continue
        const k = keyOf(p, year, kind)
        if (!enrol.has(k)) enrol.set(k, newGrid())
        addToGrid(enrol.get(k)!, person.category, person.gender)
      }
    }
    const enrolment: ReturnTable = {
      id: 'enrolment',
      title: 'Student enrolment by programme and year of study',
      dcfRef: 'Student enrolment',
      columns: ['Programme code', 'Year of study', 'Row', ...gridColumns()],
      rows: [...enrol.entries()]
        .map(([k, cells]) => {
          const [pid, year, kind] = k.split('|') as [string, string, string]
          return [byId.get(pid)!.code, year, kind, ...cells] as (string | number)[]
        })
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1])) || ROW_KINDS.indexOf(a[2] as never) - ROW_KINDS.indexOf(b[2] as never)),
    }

    // Foreign students: nationality other than IN.
    const foreign = new Map<string, number[]>()
    for (const person of people.filter((x) => x.nationality !== 'IN')) {
      const k = `${person.nationality}|${person.programId}`
      if (!foreign.has(k)) foreign.set(k, [0, 0, 0])
      const cell = person.gender === 'M' ? 0 : person.gender === 'F' ? 1 : 2
      foreign.get(k)![cell]!++
    }
    const foreignTable: ReturnTable = {
      id: 'foreign_students',
      title: 'Foreign students',
      dcfRef: 'Foreign enrolment',
      columns: ['Country (ISO code)', 'Programme code', 'Level', 'Discipline', 'Male', 'Female', 'Transgender or not recorded', 'Total'],
      rows: [...foreign.entries()].map(([k, c]) => {
        const [country, pid] = k.split('|') as [string, string]
        const p = byId.get(pid)!
        return [country, p.code, p.aisheLevel ?? GAP, disciplineName(p.discipline), c[0]!, c[1]!, c[2]!, c[0]! + c[1]! + c[2]!]
      }),
    }

    const { finals, passedBy } = await finalYear(tx, progs, surveyYear)
    const haveCerts = passedBy !== null
    const resultRows: (string | number)[][] = []
    for (const p of progs) {
      for (const [measure, list] of [['Appeared', finals.get(p.id) ?? []], ['Passed', passedBy ? (passedBy.get(p.id) ?? []) : null]] as const) {
        for (const kind of ROW_KINDS) {
          if (list === null) {
            resultRows.push([p.code, measure, kind, ...gridColumns().map(() => GAP)])
            continue
          }
          const cells = newGrid()
          for (const s of list) if (inRowKind(kind, s)) addToGrid(cells, s.category, s.gender)
          resultRows.push([p.code, measure, kind, ...cells])
        }
      }
    }
    const results: ReturnTable = {
      id: 'examination_results',
      title: 'Examination results of the final year',
      dcfRef: 'Examination results',
      columns: ['Programme code', 'Measure', 'Row', ...gridColumns()],
      rows: resultRows,
    }

    // Staff, read from Human Resources with their statutory facts.
    const staff = await staffTables(tx, asOn)

    const gaps = gapsTable([
      ['Basic information, address and contact', 'AISHE web DCF, from the institution'],
      ['Hostels and staff quarters', 'Institution records'],
      ['NCC and NSS', 'Institution records'],
      ['Infrastructure', 'Institution records'],
      ['Financial information', 'Accounts office'],
      ['Off-campus and regional centres', 'Institution records'],
      ...(haveCerts ? [] : ([['Examination results: passed (needs the Ceremonies module)', 'Controller of examinations']] as [string, string][])),
      ...(staff.present ? [] : ([['Teaching and non-teaching staff (needs the Human Resources module)', 'Human resources office']] as [string, string][])),
    ])
    return [programmeTable, enrolment, foreignTable, results, ...staff.tables, gaps]
  })
}

/**
 * The final year of each programme in an academic year (AISHE and NAAC 2.6.3): who appeared (the final-year cohort
 * with a completion that year) and who passed (certificates conferred that year; null without Ceremonies).
 */
export async function finalYear(tx: Tx, progs: Prog[], year: number): Promise<{ finals: Map<string, Person[]>; passedBy: Map<string, Person[]> | null }> {
  const byId = new Map(progs.map((p) => [p.id, p]))
  const finals = new Map<string, Person[]>()
  const allDecl = (await tx.execute(sql`
    select sp.student_id, sp.program_id, p.category, f.gender, f.religion, coalesce(f.pwbd, false) as pwbd, coalesce(f.nationality, 'IN') as nationality
      from academic_student_programs sp
      left join academic_student_profiles p on p.student_id = sp.student_id
      left join regulator_student_facts f on f.student_id = sp.student_id
     where sp.is_primary`)).rows as { student_id: string; program_id: string; category: string | null; gender: string | null; religion: string | null; pwbd: boolean; nationality: string }[]
  const declCohorts = await cohortYearsOf(tx, [...new Set(allDecl.map((x) => x.student_id))])
  const doneIds = new Set(
    ((await tx.execute(sql`select distinct c.student_id from academic_course_completions c join academic_terms t on t.id = c.term_id where ${TERM_YEAR} = ${year}`)).rows as { student_id: string }[]).map((r) => r.student_id),
  )
  for (const x of allDecl) {
    const p = byId.get(x.program_id)
    if (!p || !doneIds.has(x.student_id)) continue
    if (declCohorts.get(`${x.student_id}:${x.program_id}`) !== year - p.duration + 1) continue
    if (!finals.has(p.id)) finals.set(p.id, [])
    finals.get(p.id)!.push({ studentId: x.student_id, programId: x.program_id, category: x.category, gender: x.gender, religion: x.religion, pwbd: x.pwbd, nationality: x.nationality })
  }
  const passedBy = (await hasTable(tx, 'ceremony_certificates')) ? new Map<string, Person[]>() : null
  if (passedBy) {
    const rows = (await tx.execute(sql`
      select c.program_code, p.category, f.gender, f.religion, coalesce(f.pwbd, false) as pwbd, c.student_id
        from ceremony_certificates c
        left join academic_student_profiles p on p.student_id = c.student_id
        left join regulator_student_facts f on f.student_id = c.student_id
       where c.docstatus = 'submitted'
         and (extract(year from c.conferred_on)::int - (extract(month from c.conferred_on)::int < 6)::int) = ${year}`)).rows as {
      program_code: string; category: string | null; gender: string | null; religion: string | null; pwbd: boolean; student_id: string
    }[]
    for (const r of rows) {
      const p = progs.find((x) => x.code === r.program_code)
      if (!p) continue
      if (!passedBy.has(p.id)) passedBy.set(p.id, [])
      passedBy.get(p.id)!.push({ studentId: r.student_id, programId: p.id, category: r.category, gender: r.gender, religion: r.religion, pwbd: r.pwbd, nationality: 'IN' })
    }
  }
  return { finals, passedBy }
}

async function staffTables(tx: Tx, asOn: string): Promise<{ present: boolean; tables: ReturnTable[] }> {
  const present = await hasTable(tx, 'hr_staff')
  const mk = (id: string, title: string, rows: (string | number)[][]): ReturnTable => ({ id, title, dcfRef: title, columns: ['Designation', 'Row', ...gridColumns()], rows })
  if (!present) {
    return { present, tables: [mk('teaching_staff', 'Teaching staff', [['all', 'Total', ...gridColumns().map(() => GAP)]]), mk('non_teaching_staff', 'Non-teaching staff', [['all', 'Total', ...gridColumns().map(() => GAP)]])] }
  }
  const rows = (await tx.execute(sql`
    select s.designation, f.social_category, f.gender, f.religion, coalesce(f.pwbd, false) as pwbd, coalesce(f.is_teaching, false) as teaching
      from hr_staff s left join regulator_staff_facts f on f.staff_id = s.id
     where s.joined_on <= ${asOn}::date and (s.left_on is null or s.left_on > ${asOn}::date)`)).rows as {
    designation: string; social_category: string | null; gender: string | null; religion: string | null; pwbd: boolean; teaching: boolean
  }[]
  const out = (teaching: boolean) => {
    const groups = new Map<string, number[]>()
    for (const r of rows.filter((x) => x.teaching === teaching)) {
      for (const kind of ROW_KINDS) {
        if (!inRowKind(kind, r)) continue
        const k = `${r.designation}|${kind}`
        if (!groups.has(k)) groups.set(k, newGrid())
        addToGrid(groups.get(k)!, r.social_category, r.gender)
      }
    }
    return [...groups.entries()].map(([k, c]) => [...(k.split('|') as [string, string]), ...c] as (string | number)[]).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || ROW_KINDS.indexOf(a[1] as never) - ROW_KINDS.indexOf(b[1] as never))
  }
  return { present, tables: [mk('teaching_staff', 'Teaching staff', out(true)), mk('non_teaching_staff', 'Non-teaching staff', out(false))] }
}

