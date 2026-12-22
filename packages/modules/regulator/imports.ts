import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import type { ImportSpec, PluginActor } from '@campusos/module-framework'
import { intakes } from './schema'
import { auditReg, hasTable } from './api/common'
import { applyResult, closeAnswered, recordProgression, requireAdmin, saveIntake, saveStaffFacts, saveStudentFacts, type Actor } from './api'

/**
 * Loading the facts from a spreadsheet (P3-01c, decision 2171 pattern). Every row goes through the operation the form
 * uses; a blank cell leaves a field as it was. A student is named by exactly one of an e-mail address, a roll number
 * or a registration number: a pupil in a school often has no e-mail (NEW-1208).
 */

const ADMIN = ['institution_admin', 'super_admin'] as const
const tenantOf = (actor: PluginActor) => actor.institutionId!
const cell = (v: Record<string, string>, k: string) => (v[k] ?? '').trim()

async function studentOf(actor: PluginActor, v: Record<string, string>): Promise<string> {
  const given = (['email', 'roll_no', 'registration_no'] as const).filter((k) => cell(v, k))
  if (given.length !== 1) throw new Error('give exactly one of email, roll_no or registration_no')
  const key = given[0]!
  const value = cell(v, key).toLowerCase()
  const rows = await withTenant(tenantOf(actor), async (tx) => {
    const res =
      key === 'email'
        ? await tx.execute(sql`select id from users where role = 'student' and lower(email) = ${value}`)
        : key === 'roll_no'
          ? await tx.execute(sql`select p.student_id as id from academic_student_profiles p where p.roll_key = ${value}`)
          : await tx.execute(sql`select p.student_id as id from academic_student_profiles p where p.registration_key = ${value}`)
    return res.rows as { id: string }[]
  })
  if (!rows.length) throw new Error(`no student with ${key.replace('_', ' ')} ${cell(v, key)}`)
  if (rows.length > 1) throw new Error(`${key.replace('_', ' ')} ${cell(v, key)} matches more than one student`)
  return rows[0]!.id
}

const WHO = [
  { name: 'email', note: 'Name the student by exactly one of email, roll_no or registration_no', example: 'asha@school.test' },
  { name: 'roll_no', note: 'Roll number, as on the profile', example: 'R-107' },
  { name: 'registration_no', note: 'Registration number, as on the profile', example: 'REG/2025/0107' },
]

/** The columns present, mapped to the operation's input names; a blank cell is left out. */
function picked(v: Record<string, string>, map: Record<string, string>, fix: Record<string, (s: string) => unknown> = {}) {
  const out: Record<string, unknown> = {}
  for (const [column, field] of Object.entries(map)) {
    const raw = cell(v, column)
    if (raw !== '') out[field] = (fix[column] ?? ((s: string) => s))(raw)
  }
  return out
}
const lower = (s: string) => s.toLowerCase()
const upper = (s: string) => s.toUpperCase()

const studentRecorded = async (actor: PluginActor, studentId: string) =>
  (await withTenant(tenantOf(actor), (tx) => tx.execute(sql`select 1 from regulator_student_facts where student_id = ${studentId}`))).rows.length > 0

const staffByCode = async (actor: PluginActor, code: string): Promise<string> => {
  const rows = await withTenant(tenantOf(actor), async (tx) => {
    if (!(await hasTable(tx, 'hr_staff'))) return []
    return (await tx.execute(sql`select id from hr_staff where lower(employee_code) = ${code.toLowerCase()}`)).rows as { id: string }[]
  })
  if (!rows.length) throw new Error(`no staff member with employee code ${code}`)
  return rows[0]!.id
}

export const imports: ImportSpec[] = [
  {
    id: 'student-facts',
    title: 'Student statutory facts',
    note: 'Gender, religion, disability, nationality and the like, one row per student. A blank cell leaves the field as it was. Never put an Aadhaar number in this file: the system does not keep one.',
    roles: [...ADMIN],
    columns: [
      ...WHO.map((c) => ({ ...c, required: false })),
      { name: 'gender', note: 'M, F or T', example: 'F' },
      { name: 'name_as_aadhaar', note: 'The name only, as on the card', example: 'Asha Kumari' },
      { name: 'religion', note: 'hindu, muslim, christian, sikh, buddhist, jain, parsi, other or not_stated', example: 'hindu' },
      { name: 'pwbd', note: 'yes or no', example: 'no' },
      { name: 'disability_code', note: '1 to 21 (UDISE+ list); needs pwbd yes', example: '' },
      { name: 'disability_certificate', note: 'yes or no', example: '' },
      { name: 'disability_percent', note: '0 to 100', example: '' },
      { name: 'nationality', note: 'Two letters; blank leaves it', example: 'IN' },
      { name: 'domicile_state', note: 'Two letters', example: 'OD' },
      { name: 'mother_tongue', note: 'Up to 40 characters', example: 'Odia' },
      { name: 'pen', note: 'The UDISE+ student code, digits', example: '' },
      { name: 'rte_admitted', note: 'yes or no', example: 'no' },
      { name: 'bpl', note: 'yes or no', example: 'no' },
    ],
    row: async (actor, { values: v }) => {
      const studentId = await studentOf(actor, v)
      const had = await studentRecorded(actor, studentId)
      const input = picked(
        v,
        { gender: 'gender', name_as_aadhaar: 'nameAsAadhaar', religion: 'religion', pwbd: 'pwbd', disability_code: 'disabilityCode', disability_certificate: 'disabilityCertificate', disability_percent: 'disabilityPercent', nationality: 'nationality', domicile_state: 'domicileState', mother_tongue: 'motherTongue', pen: 'pen', rte_admitted: 'rteAdmitted', bpl: 'bpl' },
        { gender: upper, religion: lower, pwbd: lower, disability_certificate: lower, rte_admitted: lower, bpl: lower, nationality: upper, domicile_state: upper },
      )
      await saveStudentFacts(actor as never, { studentId, ...input })
      return had ? 'updated' : 'created'
    },
  },
  {
    id: 'staff-facts',
    title: 'Staff statutory facts',
    note: 'Gender, social category, qualification and whether a member of staff teaches, one row per member of staff. Needs Human Resources. A blank cell leaves the field as it was.',
    roles: [...ADMIN],
    columns: [
      { name: 'employee_code', required: true, note: 'As on the HR record', example: 'EMP-0042' },
      { name: 'gender', note: 'M, F or T', example: 'F' },
      { name: 'social_category', note: 'general, ews, obc, sc or st', example: 'general' },
      { name: 'religion', note: 'hindu, muslim, christian, sikh, buddhist, jain, parsi, other or not_stated', example: 'hindu' },
      { name: 'pwbd', note: 'yes or no', example: 'no' },
      { name: 'highest_qualification', note: 'below_secondary, secondary, higher_secondary, graduate, post_graduate, mphil, phd or post_doctoral', example: 'phd' },
      { name: 'is_teaching', note: 'yes or no', example: 'yes' },
      { name: 'appointment', note: 'regular, contract, guest or part_time', example: 'regular' },
    ],
    row: async (actor, { values: v }) => {
      const staffId = await staffByCode(actor, cell(v, 'employee_code'))
      const had = (await withTenant(tenantOf(actor), (tx) => tx.execute(sql`select 1 from regulator_staff_facts where staff_id = ${staffId}::uuid`))).rows.length > 0
      const input = picked(
        v,
        { gender: 'gender', social_category: 'socialCategory', religion: 'religion', pwbd: 'pwbd', highest_qualification: 'highestQualification', is_teaching: 'isTeaching', appointment: 'appointment' },
        { gender: upper, social_category: lower, religion: lower, pwbd: lower, highest_qualification: lower, is_teaching: lower, appointment: lower },
      )
      await saveStaffFacts(actor as never, { staffId, ...input })
      return had ? 'updated' : 'created'
    },
  },
  {
    id: 'intakes',
    title: 'Sanctioned intake',
    note: 'The seats the regulator sanctioned for a programme in an academic year (the year it starts in). The same file can be uploaded again: a row already there is replaced.',
    roles: [...ADMIN],
    columns: [
      { name: 'program_code', required: true, note: 'The programme code', example: 'BTCS' },
      { name: 'academic_year', required: true, note: 'The year the academic year starts in', example: '2025' },
      { name: 'sanctioned', required: true, note: 'Sanctioned seats', example: '60' },
    ],
    row: async (actor, { values: v }) => {
      const [p] = await withTenant(tenantOf(actor), (tx) => tx.execute(sql`select id from academic_programs where code = ${cell(v, 'program_code').toUpperCase()}`)).then((r) => r.rows as { id: string }[])
      if (!p) throw new Error(`no programme ${cell(v, 'program_code').toUpperCase()}`)
      const had = (await withTenant(tenantOf(actor), (tx) => tx.execute(sql`select 1 from ${intakes} where program_id = ${p.id}::uuid and academic_year = ${Number(cell(v, 'academic_year'))}`))).rows.length > 0
      await saveIntake(actor as never, { programId: p.id, academicYear: cell(v, 'academic_year'), sanctioned: cell(v, 'sanctioned') })
      return had ? 'updated' : 'created'
    },
  },
  {
    id: 'progressions',
    title: 'Higher studies and qualifying examinations',
    note: 'What became of a student after leaving: who went on to higher studies, and who qualified a state or national examination. One row each.',
    roles: [...ADMIN],
    columns: [
      ...WHO.map((c) => ({ ...c, required: false })),
      { name: 'academic_year', required: true, note: 'The year the academic year starts in', example: '2025' },
      { name: 'kind', required: true, note: 'higher_studies or qualifying_exam', example: 'higher_studies' },
      { name: 'detail', required: true, note: 'Up to 200 characters', example: 'MSc, a central university' },
    ],
    row: async (actor, { values: v }) => {
      const studentId = await studentOf(actor, v)
      await recordProgression(actor as never, { studentId, academicYear: cell(v, 'academic_year'), kind: cell(v, 'kind').toLowerCase(), detail: cell(v, 'detail') })
      return 'created'
    },
  },
  {
    id: 'nad-results',
    title: 'NAD status file',
    note: 'What NAD answered for each record you uploaded: accepted or rejected. A marksheet row names the roll number and semester; a certificate row its certificate number. A rejected record is sent again in the next batch. When every row of the uploaded batch has an answer, the batch closes.',
    roles: [...ADMIN],
    columns: [
      { name: 'kind', required: true, note: 'marksheet or certificate', example: 'marksheet' },
      { name: 'rroll', note: 'Marksheet: the roll number as uploaded', example: 'R-107' },
      { name: 'sem', note: 'Marksheet: the semester as uploaded, a Roman numeral', example: 'IV' },
      { name: 'cert_no', note: 'Certificate: the certificate number as uploaded', example: 'CERT-2026-0001' },
      { name: 'status', required: true, note: 'accepted or rejected', example: 'accepted' },
      { name: 'remarks', note: 'NAD’s reason, up to 500 characters', example: '' },
    ],
    row: async (actor, { values: v }, memo) => {
      requireAdmin(actor as never)
      const kind = cell(v, 'kind').toLowerCase()
      if (kind !== 'marksheet' && kind !== 'certificate') throw new Error('kind must be marksheet or certificate')
      const status = cell(v, 'status').toLowerCase()
      if (status !== 'accepted' && status !== 'rejected') throw new Error('status must be accepted or rejected')
      const remarks = cell(v, 'remarks')
      if (remarks.length > 500) throw new Error('remarks are at most 500 characters')
      const matchKey = kind === 'marksheet' ? `${cell(v, 'rroll')}|${cell(v, 'sem')}`.toUpperCase() : cell(v, 'cert_no').toUpperCase()
      if (kind === 'marksheet' ? !cell(v, 'rroll') || !cell(v, 'sem') : !cell(v, 'cert_no')) throw new Error(kind === 'marksheet' ? 'a marksheet row needs rroll and sem' : 'a certificate row needs cert_no')
      const batchId = await withTenant(tenantOf(actor), (tx) => applyResult(tx, tenantOf(actor), { kind, matchKey, status, remarks: remarks || null }))
      const seen = (memo.get('batches') as Set<string> | undefined) ?? new Set<string>()
      seen.add(batchId)
      memo.set('batches', seen)
      const counts = (memo.get('counts') as { accepted: number; rejected: number } | undefined) ?? { accepted: 0, rejected: 0 }
      counts[status]++
      memo.set('counts', counts)
      return 'updated'
    },
    finish: async (actor, memo) => {
      const ids = [...((memo.get('batches') as Set<string> | undefined) ?? [])]
      const counts = memo.get('counts') as { accepted: number; rejected: number } | undefined
      await withTenant(tenantOf(actor), async (tx) => {
        if (counts) await auditReg(tx, actor as unknown as Actor, tenantOf(actor), 'nad.result_imported', 'regulator_nad_batches', ids[0]!, 'Imported a NAD status file', counts)
        await closeAnswered(tx, actor as unknown as Actor, tenantOf(actor), ids)
      })
    },
  },
]
