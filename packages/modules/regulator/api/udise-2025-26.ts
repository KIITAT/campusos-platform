import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { QUALIFICATIONS } from '../schema'
import { hasTable, requireAdmin, type Actor, type Tx } from './common'
import { gapsTable, staffSubject, GAP, type ReturnTable } from './returns'
import { requireSetting } from './settings'
import { academicYearLabel } from './years'

/**
 * UDISE+ student profile and teacher list, academic year 2025-26 codes (decision 2184). One row per pupil on the
 * session's school-section rolls; a column nothing holds is the gap marker, one the portal fills is blank. No Aadhaar
 * number is held, so that column is always blank. The teacher codes are not verified against the DCF (NEW-1197).
 */

const GENDER: Record<string, number> = { M: 1, F: 2, T: 3 }
const SOCIAL: Record<string, number> = { general: 1, sc: 2, st: 3, obc: 4, ews: 1 }
const MINORITY: Record<string, number> = { muslim: 1, christian: 2, sikh: 3, buddhist: 4, parsi: 5, jain: 6, hindu: 7, other: 7 }
const yesNo = (v: boolean | null) => (v === null ? '' : v ? 1 : 2)
const dmy = (iso: string | null) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '')

interface Pupil {
  id: string
  label: string
  name: string | null
  email: string | null
  dob: string | null
  udise_grade: string | null
  udise_stream: number | null
  roll_no: string | null
  registration_no: string | null
  address_line: string | null
  city: string | null
  postal_code: string | null
  phone: string | null
  category: string | null
  pen: string | null
  gender: string | null
  name_as_aadhaar: string | null
  religion: string | null
  pwbd: boolean | null
  disability_code: number | null
  disability_certificate: boolean | null
  disability_percent: number | null
  nationality: string | null
  mother_tongue: string | null
  rte_admitted: boolean | null
  bpl: boolean | null
  admitted_on: string | null
}

/** Column name and value, together so they cannot drift apart. */
const COLUMNS = (year: string, udise: string): [string, (p: Pupil) => string | number][] => [
  ['Academic Year', () => year],
  ['UDISE Code', () => udise],
  ['Grade/Class', (p) => p.udise_grade ?? GAP],
  // A letter of its own: the `I` of `VIII` and the `G` of `UKG` are not sections (NEW-1610).
  ['Section', (p) => p.label.match(/(?:^|[ \-0-9])([A-Z])$/)?.[1] ?? GAP],
  ['Student National Code', (p) => p.pen ?? ''],
  ['Section Roll No', (p) => p.roll_no ?? ''],
  ['4.1.1 Name', (p) => (p.name ?? '').toUpperCase()],
  ['4.1.2 Gender', (p) => GENDER[p.gender ?? ''] ?? ''],
  ['4.1.3 DOB', (p) => dmy(p.dob)],
  ['4.1.4 Mother’s name', () => GAP],
  ['4.1.5 Father’s name', () => GAP],
  ['4.1.6 Guardian’s name', () => GAP],
  ['4.1.7 Aadhaar', () => ''],
  ['4.1.8 Name as per Aadhaar', (p) => p.name_as_aadhaar ?? ''],
  ['4.1.9a Address', (p) => [p.address_line, p.city].filter(Boolean).join(', ')],
  ['4.1.9b Pincode', (p) => p.postal_code ?? ''],
  ['4.1.10a Mobile', (p) => p.phone ?? ''],
  ['4.1.10b Alternate mobile', () => ''],
  ['4.1.11 Email', (p) => p.email ?? ''],
  ['4.1.12 Mother tongue', (p) => p.mother_tongue ?? ''],
  ['4.1.13 Social category', (p) => SOCIAL[p.category ?? ''] ?? ''],
  ['4.1.14 Minority group', (p) => MINORITY[p.religion ?? ''] ?? ''],
  ['4.1.15 BPL', (p) => yesNo(p.bpl)],
  ['4.1.15 AAY', () => ''],
  ['4.1.16 EWS', (p) => (p.category ? (p.category === 'ews' ? 1 : 2) : '')],
  // `pwbd` is null only with no facts recorded at all: blank then, not "no" (NEW-1611).
  ['4.1.17 CWSN', (p) => yesNo(p.pwbd)],
  ['4.1.17 Impairment code', (p) => p.disability_code ?? ''],
  ['4.1.17 Disability certificate', (p) => yesNo(p.disability_certificate)],
  ['4.1.17 Disability percentage', (p) => p.disability_percent ?? ''],
  ['4.1.18 Indian national', (p) => (p.pwbd === null ? '' : yesNo((p.nationality ?? 'IN') === 'IN'))],
  ['4.1.19 Out of school', () => ''],
  ['4.1.20 Blood group', () => ''],
  ['4.2.1 Admission number', (p) => p.registration_no ?? ''],
  ['4.2.2 Admission date', (p) => dmy(p.admitted_on)],
  ['4.2.3a Medium', () => GAP],
  ['4.2.3b Languages', () => GAP],
  ['4.2.4 Stream', (p) => (p.udise_grade === '11' || p.udise_grade === '12' ? (p.udise_stream ?? GAP) : '')],
  ['4.2.5a Previous year status', () => ''],
  ['4.2.5b Previous year class', () => ''],
  ['4.2.6 RTE 12C', (p) => (p.pwbd === null ? '' : yesNo(p.rte_admitted ?? false))],
  ['4.2.6 RTE amount claimed', () => ''],
  ['4.2.7a Previous exam appeared', () => ''],
  ['4.2.7b Previous exam percentage', () => ''],
  ['4.2.8 Days attended', () => ''],
]

export async function udiseReturn(actor: Actor, input: { academicYear: number }): Promise<ReturnTable[]> {
  const tenant = requireAdmin(actor)
  const { academicYear } = input
  return withTenant(tenant, async (tx) => {
    const udise = await requireSetting(tx, 'udiseCode', 'UDISE code')
    const cols = COLUMNS(academicYearLabel(academicYear), udise)
    // A pupil who left (withdrawn or transferred out) is off the rolls; one promoted at the session's end is not.
    // The admission date is the first school-class declaration, not this year's promotion.
    const pupils = (await tx.execute(sql`
      select u.id, sec.label, u.name, u.email, u.date_of_birth::text as dob, pf.udise_grade, pf.udise_stream,
             p.roll_no, p.registration_no, p.address_line, p.city, p.postal_code, p.phone, p.category,
             f.pen, f.gender, f.name_as_aadhaar, f.religion, f.pwbd, f.disability_code, f.disability_certificate,
             f.disability_percent, f.nationality, f.mother_tongue, f.rte_admitted, f.bpl,
             (select min(d.declared_on)::text from academic_student_programs d join academic_programs dp on dp.id = d.program_id
               where d.student_id = u.id and dp.level = 'school') as admitted_on
        from academic_section_members m
        join academic_sections sec on sec.id = m.section_id
        join academic_programs prog on prog.id = sec.program_id and prog.level = 'school'
        join users u on u.id = m.user_id and u.erased_at is null
        left join academic_student_profiles p on p.student_id = u.id
        left join regulator_student_facts f on f.student_id = u.id
        left join regulator_program_facts pf on pf.program_id = prog.id
       where sec.admission_year = ${academicYear}
         and exists (select 1 from academic_student_programs sp
                      where sp.student_id = u.id and sp.program_id = prog.id and sp.status not in ('withdrawn', 'transferred_out'))
       order by prog.code, sec.label, p.roll_no, u.name`)).rows as unknown as Pupil[]
    const students: ReturnTable = {
      id: 'students',
      title: 'Student profile',
      dcfRef: 'Section 4',
      columns: cols.map(([name]) => name),
      rows: pupils.map((p) => cols.map(([, value]) => value(p))),
      subjects: pupils.map((p) => ({ subjectId: p.id, entity: 'regulator_student_facts', entityId: p.id })),
    }
    const unrecorded = pupils.filter((p) => p.pwbd === null || !p.category).length
    const teachers = await teacherTable(tx, `${academicYear}-09-30`)
    const gaps = gapsTable([
      ...(unrecorded ? ([[`${unrecorded} pupils have no facts or social category recorded, so those columns are blank`, 'Returns, Student and staff facts, and the student profile']] as [string, string][]) : []),
      ['Sections 1A to 2 (school profile, facilities)', 'UDISE+ web form, from the school'],
      ['Section 4.3 and Section 5', 'UDISE+ web form, from the school'],
      ['4.1.4 to 4.1.6 Mother’s, father’s and guardian’s names', 'Admission records'],
      ['4.2.3a and 4.2.3b Medium and languages', 'School records'],
      ['Grade/Class or Section marked not held', 'Set the programme’s UDISE grade; end section labels with the section letter'],
      ...(teachers ? [] : ([['Section 3 teachers (needs the Human Resources module)', 'School office']] as [string, string][])),
    ])
    return [students, ...(teachers ? [teachers] : []), gaps]
  })
}

async function teacherTable(tx: Tx, asOn: string): Promise<ReturnTable | null> {
  if (!(await hasTable(tx, 'hr_staff'))) return null
  const rows = (await tx.execute(sql`
    select s.id, s.user_id, s.name, f.gender, f.social_category, f.appointment, f.highest_qualification
      from hr_staff s join regulator_staff_facts f on f.staff_id = s.id and f.is_teaching
     where s.joined_on <= ${asOn}::date and (s.left_on is null or s.left_on > ${asOn}::date)
     order by s.name`)).rows as { id: string; user_id: string | null; name: string; gender: string | null; social_category: string | null; appointment: string | null; highest_qualification: string | null }[]
  return {
    id: 'teachers',
    subjects: rows.map(staffSubject),
    title: 'Teachers',
    dcfRef: 'Section 3',
    columns: ['Name', 'Gender', 'Social category', 'Nature of appointment', 'Academic qualification'],
    rows: rows.map((r) => {
      const q = QUALIFICATIONS.indexOf(r.highest_qualification as never)
      return [r.name.toUpperCase(), GENDER[r.gender ?? ''] ?? '', SOCIAL[r.social_category ?? ''] ?? '', r.appointment ?? '', q < 0 ? '' : q + 1]
    }),
  }
}
