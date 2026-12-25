import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { csvCell } from '@campusos/module-framework'
import { apaarIdsWithin, gpaPolicyVersions, todayIST } from '@campusos/module-academic/api'
import { notify } from '@campusos/module-notices/api'
import { gradePointAverage, type Attempt } from '@campusos/module-academic/gpa'
import { nadBatchRows, nadBatches } from '../schema'
import { cohortYearsOf } from './cohort'
import { inText, auditReg, hasTable, requireAdmin, type Actor, type Tx } from './common'
import { RegulatorError, nadStateError } from './errors'
import {
  MAX_SUBJECTS, MARKSHEET_HEADERS_FIXED, CERTIFICATE_HEADERS,
  MONTHS, casteCode, ddmmyyyy, dec2, genderCode, graduationLevel, marksheetHeader, roman,
} from './nad-format'
import { batchRefSchema, buildBatchSchema, closeBatchSchema } from './schemas'
import { requireSetting } from './settings'
import { academicYearLabel, academicYearOf } from './years'

/**
 * NAD marksheets (with ABC credits) and certificates, built from the records (P3-01d, decisions 2165 to 2173).
 *
 * A batch is one generated file, kept as built. Nothing is sent: the office downloads it, uploads it on the NAD portal
 * and says so (`markUploaded`); only then does each row become a record of what NAD holds, so the next batch sends
 * O (new), M (changed) or C (cancelled) for the difference only. Everything is read set-based, a query per kind of
 * fact for the whole batch, never a query per student (decision 2194).
 */

type Op = 'O' | 'M' | 'C'
export type BlockReason =
  | 'marks_recompute_required' | 'programme_missing' | 'registration_no_missing' | 'roll_no_missing' | 'date_of_birth_missing'
  | 'admission_year_missing' | 'too_many_subjects' | 'aadhaar_name_missing' | 'grade_points_missing'
  | 'duplicate_roll_no' | 'cancellation_retry_later'
export interface Blocked { studentId: string; name: string | null; reason: BlockReason }

interface Built {
  subjectKey: string
  studentId: string
  matchKey: string
  op: Op
  hash: string
  /** The row as cells, in the header's order up to the subjects this row has. */
  cells: string[]
  sortKey: string
}

interface Person {
  id: string; name: string | null; dob: string | null; roll_no: string | null; registration_no: string | null
  category: string | null; gender: string | null; name_as_aadhaar: string | null
}
interface Record_ { subject_key: string; content_sha256: string; last_op: Op; status: 'sent' | 'accepted' | 'rejected' }

const SEP = '\u001f'
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const present = (v: string | null | undefined) => v !== null && v !== undefined && v.trim() !== ''

/** The op a record asks for, in the order of decision 2170, or null to send nothing. */
function opFor(rec: Record_ | undefined, hash: string, cancelled: boolean): Op | null {
  // A cancellation NAD rejected stays queued until it is accepted (decision 2196).
  if (cancelled) return !rec ? null : rec.last_op !== 'C' || rec.status === 'rejected' ? 'C' : null
  if (!rec) return 'O'
  if (rec.status === 'rejected') return rec.last_op
  return rec.content_sha256 !== hash ? 'M' : null
}

async function people(tx: Tx, ids: readonly string[]): Promise<Map<string, Person>> {
  if (!ids.length) return new Map()
  const r = await tx.execute(sql`
    select u.id, u.name, u.date_of_birth::text as dob, p.roll_no, p.registration_no, p.category, f.gender, f.name_as_aadhaar
      from users u
      left join academic_student_profiles p on p.student_id = u.id
      left join regulator_student_facts f on f.student_id = u.id
     where u.id ${inText(ids)}`)
  return new Map((r.rows as unknown as Person[]).map((p) => [p.id, p]))
}

async function records(tx: Tx, kind: 'marksheet' | 'certificate', keys: readonly string[]): Promise<Map<string, Record_>> {
  if (!keys.length) return new Map()
  const r = await tx.execute(sql`select subject_key, content_sha256, last_op, status from regulator_nad_records where kind = ${kind} and subject_key ${inText(keys)}`)
  return new Map((r.rows as unknown as Record_[]).map((x) => [x.subject_key, x]))
}

// --- marksheets --------------------------------------------------------------

interface Completion { student_id: string; credits: number; grade_points: string | null; grade_label: string | null; passed: boolean; code: string; title: string }

async function marksheetRows(tx: Tx, termId: string, org: { code: string; name: string }) {
  const termRes = await tx.execute(sql`select id, code, kind, starts_on::text as starts_on, ends_on::text as ends_on from academic_terms where id = ${termId}::uuid`)
  const term = termRes.rows[0] as { id: string; code: string; kind: 'regular' | 'summer' | 'winter'; starts_on: string; ends_on: string } | undefined
  if (!term) throw new RegulatorError(404, 'not_found', 'no such term')
  const comps = (
    await tx.execute(sql`
      select c.student_id, c.credits, c.grade_points::text as grade_points, c.grade_label, c.passed, co.code, co.title
        from academic_course_completions c join academic_courses co on co.id = c.course_id
       where c.term_id = ${termId}::uuid and c.source = 'internal'
       order by c.student_id, co.code`)
  ).rows as unknown as Completion[]
  const byStudent = new Map<string, Completion[]>()
  for (const c of comps) byStudent.set(c.student_id, [...(byStudent.get(c.student_id) ?? []), c])
  const ids = [...byStudent.keys()]
  if (!ids.length) return { term, rows: [] as Built[], blocked: [] as Blocked[], skipped: 0, subjects: 0 }

  const persons = await people(tx, ids)
  const abc = await apaarIdsWithin(tx, ids)
  const cohorts = await cohortYearsOf(tx, ids)
  const versions = await gpaPolicyVersions(tx)
  const progs = new Map(
    (
      await tx.execute(sql`select p.id, p.code, p.name, p.level, p.exit_of_program_id, d.name as dept from academic_programs p join academic_departments d on d.id = p.department_id`)
    ).rows.map((r) => [(r as { id: string }).id, r as { id: string; code: string; name: string; level: string; exit_of_program_id: string | null; dept: string }]),
  )
  const decls = (
    await tx.execute(sql`select student_id, program_id, is_primary, declared_on::text as declared_on, ended_on::text as ended_on from academic_student_programs where student_id ${inText(ids)}`)
  ).rows as { student_id: string; program_id: string; is_primary: boolean; declared_on: string; ended_on: string | null }[]
  const regular = (
    await tx.execute(sql`
      select distinct c.student_id, t.id, t.starts_on::text as starts_on
        from academic_course_completions c join academic_terms t on t.id = c.term_id
       where c.student_id ${inText(ids)} and c.source = 'internal' and t.kind = 'regular'`)
  ).rows as { student_id: string; id: string; starts_on: string }[]
  const attempts = (
    await tx.execute(sql`
      select c.student_id, c.course_id, c.credits, c.grade_points::text as grade_points, c.passed, c.term_id, t.starts_on::text as starts_on
        from academic_course_completions c left join academic_terms t on t.id = c.term_id
       where c.student_id ${inText(ids)}`)
  ).rows as { student_id: string; course_id: string; credits: number; grade_points: string | null; passed: boolean; term_id: string | null; starts_on: string | null }[]
  const pending = new Set<string>()
  if (await hasTable(tx, 'exam_marks')) {
    const r = await tx.execute(sql`
      select distinct m.student_id from exam_marks m
        join exams e on e.id = m.exam_id join academic_offerings o on o.id = e.offering_id
       where m.needs_recompute and o.term_id = ${termId}::uuid and m.student_id ${inText(ids)}`)
    for (const x of r.rows as { student_id: string }[]) pending.add(x.student_id)
  }
  const recs = await records(tx, 'marksheet', ids.map((s) => `${s}:${termId}`))

  const declsOf = new Map<string, typeof decls>()
  for (const d of decls) declsOf.set(d.student_id, [...(declsOf.get(d.student_id) ?? []), d])
  const regOf = new Map<string, typeof regular>()
  for (const r of regular) regOf.set(r.student_id, [...(regOf.get(r.student_id) ?? []), r])
  const attOf = new Map<string, typeof attempts>()
  for (const a of attempts) attOf.set(a.student_id, [...(attOf.get(a.student_id) ?? []), a])
  const toAttempt = (a: (typeof attempts)[number]): Attempt => ({ courseId: a.course_id, termStartsOn: a.starts_on, credits: a.credits, points: a.grade_points === null ? null : Number(a.grade_points), passed: a.passed })
  const familyOf = (programId: string): Set<string> => {
    const root = progs.get(programId)?.exit_of_program_id ?? programId
    const fam = new Set([root])
    for (const p of progs.values()) if (p.exit_of_program_id === root) fam.add(p.id)
    return fam
  }

  const rows: Built[] = []
  const blocked: Blocked[] = []
  let skipped = 0
  let subjects = 0
  for (const studentId of ids) {
    const person = persons.get(studentId)
    const mine = byStudent.get(studentId)!
    const block = (reason: BlockReason) => blocked.push({ studentId, name: person?.name ?? null, reason })
    if (pending.has(studentId)) { block('marks_recompute_required'); continue }
    // The programme of the row: the declaration whose [declared_on, ended_on) holds the term's last day.
    const live = (declsOf.get(studentId) ?? []).filter((d) => d.declared_on <= term.ends_on && (d.ended_on === null || d.ended_on > term.ends_on))
    live.sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || b.declared_on.localeCompare(a.declared_on))
    const programmeId = live[0]?.program_id
    const prog = programmeId ? progs.get(programmeId) : undefined
    if (!prog) { block('programme_missing'); continue }
    if (!present(person?.registration_no)) { block('registration_no_missing'); continue }
    if (!present(person?.roll_no)) { block('roll_no_missing'); continue }
    if (!person?.dob) { block('date_of_birth_missing'); continue }
    const admissionYear = cohorts.get(`${studentId}:${prog.id}`)
    if (admissionYear === undefined) { block('admission_year_missing'); continue }
    if (mine.length > MAX_SUBJECTS) { block('too_many_subjects'); continue }
    const abcId = abc.get(studentId) ?? ''
    if (abcId && !present(person.name_as_aadhaar)) { block('aadhaar_name_missing'); continue }
    if (abcId && mine.some((c) => c.grade_points === null)) { block('grade_points_missing'); continue }

    const fam = familyOf(prog.id)
    const earliest = (declsOf.get(studentId) ?? []).filter((d) => fam.has(d.program_id)).reduce((m, d) => (d.declared_on < m ? d.declared_on : m), '9999-12-31')
    const regs = (regOf.get(studentId) ?? []).filter((r) => r.starts_on >= earliest)
    const before = regs.filter((r) => r.starts_on < term.starts_on).length
    const ordinal = term.kind === 'regular' ? before + 1 : Math.max(1, before)

    const termAttempts = (attOf.get(studentId) ?? []).filter((a) => a.term_id === termId).map(toAttempt)
    const allAttempts = (attOf.get(studentId) ?? []).filter((a) => a.starts_on === null || a.starts_on <= term.starts_on).map(toAttempt)
    const sgpa = gradePointAverage(termAttempts, versions).value
    const cgpa = gradePointAverage(allAttempts, versions).value
    let totCredit = 0
    let totPoints = 0
    let anyPoints = false
    const subj: string[][] = mine.map((c) => {
      const earned = c.passed ? c.credits : 0
      const pts = c.grade_points === null ? null : Number(c.grade_points)
      totCredit += earned
      if (pts !== null) { totPoints += earned * pts; anyPoints = true }
      const label = c.grade_label ?? ''
      return [
        c.title, c.code, c.passed ? 'PASS' : 'FAIL', label, dec2(pts), String(earned), pts === null ? '' : dec2(earned * pts),
        label, label, String(c.credits), String(earned), dec2(c.credits * 10),
      ]
    })
    const endYear = term.ends_on.slice(0, 4)
    const fixed: Record<(typeof MARKSHEET_HEADERS_FIXED)[number], string> = {
      ORG_CODE: org.code, ORG_NAME: org.name, ACADEMIC_COURSE_ID: prog.code, COURSE_NAME: prog.name, ADMISSION_YEAR: String(admissionYear), STREAM: prog.dept,
      SESSION: academicYearLabel(academicYearOf(term.starts_on)), REGN_NO: person.registration_no!, RROLL: person.roll_no!, ABC_ACCOUNT_ID: abcId,
      CNAME: person.name ?? '', AADHAAR_NAME: person.name_as_aadhaar ?? '', GENDER: genderCode(person.gender), DOB: ddmmyyyy(person.dob),
      CASTE: casteCode(person.category), MRKS_REC_STATUS: '', RESULT: mine.every((c) => c.passed) ? 'PASS' : 'FAIL', YEAR: endYear,
      MONTH: MONTHS[Number(term.ends_on.slice(5, 7)) - 1]!, SEM: roman(ordinal), TERM_TYPE: term.kind === 'regular' ? 'Semester' : term.kind === 'summer' ? 'Summer' : 'Winter',
      TOT_CREDIT: String(totCredit), TOT_CREDIT_POINTS: anyPoints ? dec2(totPoints) : '', CGPA: dec2(cgpa), CGPA_SCALE: '10', SGPA: dec2(sgpa),
    }
    const cells = MARKSHEET_HEADERS_FIXED.map((h) => fixed[h])
    const statusAt = MARKSHEET_HEADERS_FIXED.indexOf('MRKS_REC_STATUS')
    const hash = sha([...cells.filter((_, i) => i !== statusAt), ...subj.flat()].join(SEP))
    const subjectKey = `${studentId}:${termId}`
    const op = opFor(recs.get(subjectKey), hash, false)
    if (!op) { skipped++; continue }
    cells[statusAt] = op
    subjects = Math.max(subjects, subj.length)
    rows.push({ subjectKey, studentId, matchKey: `${fixed.RROLL}|${fixed.SEM}`.toUpperCase(), op, hash, cells: [...cells, ...subj.flat()], sortKey: fixed.RROLL })
  }
  // A status file names a row by roll number and semester, case ignored: two students sharing that cannot both go.
  const seen = new Map<string, number>()
  for (const r of rows) seen.set(r.matchKey, (seen.get(r.matchKey) ?? 0) + 1)
  for (const r of rows.filter((x) => seen.get(x.matchKey)! > 1)) blocked.push({ studentId: r.studentId, name: persons.get(r.studentId)?.name ?? null, reason: 'duplicate_roll_no' })
  return { term, rows: rows.filter((x) => seen.get(x.matchKey) === 1), blocked, skipped, subjects }
}

// --- certificates ------------------------------------------------------------

async function certificateRows(tx: Tx, org: { code: string; name: string }) {
  if (!(await hasTable(tx, 'ceremony_certificates'))) throw new RegulatorError(409, 'ceremonies_not_installed', 'Certificates need the Ceremonies module.')
  const certs = (
    await tx.execute(sql`
      select c.id, c.serial, c.student_id, c.student_name, c.program_code, c.program_name, c.cgpa::text as cgpa, c.conferred_on::text as conferred, c.docstatus, p.level
        from ceremony_certificates c left join academic_programs p on p.code = c.program_code
       where c.docstatus in ('submitted', 'cancelled') order by c.serial`)
  ).rows as { id: string; serial: string; student_id: string; student_name: string; program_code: string; program_name: string; cgpa: string | null; conferred: string; docstatus: string; level: string | null }[]
  const ids = [...new Set(certs.map((c) => c.student_id))]
  const persons = await people(tx, ids)
  const abc = await apaarIdsWithin(tx, ids)
  const recs = await records(tx, 'certificate', certs.map((c) => c.id))
  const waiting = await backingOff(tx)
  const rows: Built[] = []
  const blocked: Blocked[] = []
  let skipped = 0
  for (const c of certs) {
    const person = persons.get(c.student_id)
    const block = (reason: BlockReason) => blocked.push({ studentId: c.student_id, name: person?.name ?? c.student_name, reason })
    const rec = recs.get(c.id)
    // A cancelled certificate nobody was told of, or one already cancelled at NAD, is nothing to send.
    if (c.docstatus === 'cancelled' && (!rec || (rec.last_op === 'C' && rec.status !== 'rejected'))) { skipped++; continue }
    if (c.docstatus === 'cancelled' && waiting.has(c.id)) { block('cancellation_retry_later'); continue }
    if (!present(person?.registration_no)) { block('registration_no_missing'); continue }
    if (!present(person?.roll_no)) { block('roll_no_missing'); continue }
    if (!person?.dob) { block('date_of_birth_missing'); continue }
    // A recoded programme must not send a doctorate as UG. A cancellation goes regardless: NAD matches it by number.
    if (!c.level && c.docstatus !== 'cancelled') { block('programme_missing'); continue }
    const fixed: Record<(typeof CERTIFICATE_HEADERS)[number], string> = {
      ORG_CODE: org.code, ORG_NAME: org.name, ACADEMIC_COURSE_ID: c.program_code, COURSE_NAME: c.program_name,
      SESSION: academicYearLabel(academicYearOf(c.conferred)), REGN_NO: person.registration_no!, RROLL: person.roll_no!, ABC_ACCOUNT_ID: abc.get(c.student_id) ?? '',
      CNAME: c.student_name, GENDER: genderCode(person.gender), DOB: ddmmyyyy(person.dob), CASTE: casteCode(person.category), MRKS_REC_STATUS: '', RESULT: 'PASS',
      YEAR: c.conferred.slice(0, 4), MONTH: MONTHS[Number(c.conferred.slice(5, 7)) - 1]!, DOI: ddmmyyyy(c.conferred), CERT_NO: c.serial, CGPA: dec2(c.cgpa),
      GRADUATION_LEVEL: graduationLevel(c.level ?? 'undergraduate'),
    }
    const cells = CERTIFICATE_HEADERS.map((h) => fixed[h])
    const statusAt = CERTIFICATE_HEADERS.indexOf('MRKS_REC_STATUS')
    const hash = sha(cells.filter((_, i) => i !== statusAt).join(SEP))
    const op = opFor(rec, hash, c.docstatus === 'cancelled')
    if (!op) { skipped++; continue }
    cells[statusAt] = op
    rows.push({ subjectKey: c.id, studentId: c.student_id, matchKey: c.serial.toUpperCase(), op, hash, cells, sortKey: c.serial })
  }
  return { rows, blocked, skipped }
}

/** Rejected cancellations not yet due again: 1, 2, 4 ... days (at most 30) after the last rejection (decision 2196). */
async function backingOff(tx: Tx): Promise<Set<string>> {
  const r = await tx.execute(sql`
    select rec.subject_key from regulator_nad_records rec
     where rec.kind = 'certificate' and rec.last_op = 'C' and rec.status = 'rejected'
       and now() < rec.updated_at + make_interval(days => least(30, power(2, greatest(0, (
             select count(*) from regulator_nad_batch_rows r join regulator_nad_batches b on b.id = r.batch_id
              where b.kind = 'certificate' and r.subject_key = rec.subject_key and r.op = 'C' and r.status = 'rejected') - 1)))::int)`)
  return new Set((r.rows as { subject_key: string }[]).map((x) => x.subject_key))
}

// --- batches -----------------------------------------------------------------

const csvLine = (cells: string[]) => cells.map(csvCell).join(',')

export interface BatchSummary {
  id: string
  kind: 'marksheet' | 'certificate'
  trial: boolean
  status: string
  fileName: string
  fileSha256: string
  rowCount: number
  blocked: Blocked[]
  skipped: number
}

/** One advisory lock per institution and kind serialises every act on a batch (decision 2170). */
const lockKey = (tenant: string, kind: string) => sql`select pg_advisory_xact_lock(hashtextextended(${`regulator.nad:${tenant}:${kind}`}, 0))`

export async function buildBatch(actor: Actor, input: unknown): Promise<BatchSummary> {
  const tenant = requireAdmin(actor)
  const data = buildBatchSchema.parse(input)
  if (data.kind === 'marksheet' && !data.termId) throw new RegulatorError(400, 'invalid', 'A marksheet batch is for one term.')
  if (data.kind === 'certificate' && data.termId) throw new RegulatorError(400, 'invalid', 'A certificate batch is not for a term.')
  return withTenant(tenant, async (tx) => {
    await tx.execute(lockKey(tenant, data.kind))
    if (!data.trial) {
      const open = await tx.execute(sql`select 1 from regulator_nad_batches where kind = ${data.kind} and status in ('built', 'uploaded') and not trial`)
      if (open.rows.length) throw new RegulatorError(409, 'nad_batch_open', 'Finish or discard the open batch first.')
    }
    const code = await requireSetting(tx, 'nadOrgCode', 'NAD organisation code')
    const named = (await tx.execute(sql`select s.org_name, i.name from institutions i left join regulator_settings s on s.institution_id = i.id where i.id = ${tenant}::uuid`)).rows[0] as { org_name: string | null; name: string } | undefined
    const org = { code, name: named?.org_name ?? named?.name ?? '' }

    let rows: Built[]
    let blocked: Blocked[]
    let skipped: number
    let header: string[]
    let label: string
    if (data.kind === 'marksheet') {
      const m = await marksheetRows(tx, data.termId!, org)
      ;({ rows, blocked, skipped } = m)
      header = marksheetHeader(m.subjects)
      label = m.term.code
      const width = header.length
      rows = rows.map((r) => ({ ...r, cells: [...r.cells, ...Array(Math.max(0, width - r.cells.length)).fill('')] }))
    } else {
      const c = await certificateRows(tx, org)
      ;({ rows, blocked, skipped } = c)
      header = [...CERTIFICATE_HEADERS]
      label = todayIST().replaceAll('-', '')
    }
    rows.sort((a, b) => a.sortKey.localeCompare(b.sortKey))
    const text = [csvLine(header), ...rows.map((r) => csvLine(r.cells))].join('\r\n') + '\r\n'
    const bytes = Buffer.from(text, 'utf8')
    const digest = createHash('sha256').update(bytes).digest('hex')
    const fileName = `${data.trial ? 'TRIAL-' : ''}nad-${data.kind}-${label}-${digest.slice(0, 6)}.csv`

    const [batch] = await tx
      .insert(nadBatches)
      .values({ institutionId: tenant, kind: data.kind, termId: data.termId ?? null, trial: data.trial, fileName, fileSha256: digest, fileBytes: bytes, rowCount: rows.length, blocked, builtBy: actor.id })
      .returning({ id: nadBatches.id })
    for (let from = 0; from < rows.length; from += 1000) {
      await tx.insert(nadBatchRows).values(
        rows.slice(from, from + 1000).map((r) => ({ batchId: batch!.id, institutionId: tenant, subjectKey: r.subjectKey, studentId: r.studentId, op: r.op, contentSha256: r.hash, matchKey: r.matchKey })),
      )
    }
    await auditReg(tx, actor, tenant, 'nad.batch_built', 'regulator_nad_batches', batch!.id, `Built a ${data.trial ? 'trial ' : ''}NAD ${data.kind} file`, { batchId: batch!.id, kind: data.kind, rows: rows.length, blocked: blocked.length, trial: data.trial })
    return { id: batch!.id, kind: data.kind, trial: data.trial, status: 'built', fileName, fileSha256: digest, rowCount: rows.length, blocked, skipped }
  }).catch((e) => {
    if ((e as { cause?: { constraint?: string } }).cause?.constraint === 'regulator_nad_batches_one_open') throw new RegulatorError(409, 'nad_batch_open', 'Finish or discard the open batch first.')
    throw e
  })
}

/** The batch, locked behind the institution's lock for its kind; 404 when it is not this institution's. */
async function lockedBatch(tx: Tx, tenant: string, batchId: string) {
  const first = await tx.execute(sql`select kind from regulator_nad_batches where id = ${batchId}::uuid`)
  const kind = (first.rows[0] as { kind: string } | undefined)?.kind
  if (!kind) throw new RegulatorError(404, 'not_found', 'no such batch')
  await tx.execute(lockKey(tenant, kind))
  const r = await tx.execute(sql`select id, kind, trial, status from regulator_nad_batches where id = ${batchId}::uuid for update`)
  return r.rows[0] as { id: string; kind: 'marksheet' | 'certificate'; trial: boolean; status: string }
}

export async function discardBatch(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const { batchId } = batchRefSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const b = await lockedBatch(tx, tenant, batchId)
    if (b.status !== 'built') throw new RegulatorError(409, 'nad_batch_state', 'Only a batch that was built and not yet uploaded can be discarded.')
    await tx.execute(sql`update regulator_nad_batches set status = 'discarded' where id = ${batchId}::uuid`)
    const n = ((await tx.execute(sql`select row_count from regulator_nad_batches where id = ${batchId}::uuid`)).rows[0] as { row_count: number }).row_count
    await auditReg(tx, actor, tenant, 'nad.batch_discarded', 'regulator_nad_batches', batchId, 'Discarded a NAD batch', { batchId, kind: b.kind, rows: n, trial: b.trial })
    return { id: batchId, status: 'discarded' }
  }).catch(nadStateError)
}

/** The office uploaded the file on the NAD portal: each row now becomes what NAD holds (decision 2170). */
export async function markUploaded(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const { batchId } = batchRefSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const b = await lockedBatch(tx, tenant, batchId)
    if (b.status !== 'built' || b.trial) throw new RegulatorError(409, 'nad_batch_state', 'Only a real batch that was built and not yet uploaded can be marked uploaded.')
    await tx.execute(sql`update regulator_nad_batches set status = 'uploaded', uploaded_by = ${actor.id}, uploaded_at = now() where id = ${batchId}::uuid`)
    await tx.execute(sql`
      insert into regulator_nad_records (institution_id, kind, subject_key, student_id, content_sha256, last_op, last_batch_id, status)
      select r.institution_id, ${b.kind}, r.subject_key, r.student_id, r.content_sha256, r.op, r.batch_id, 'sent' from regulator_nad_batch_rows r where r.batch_id = ${batchId}::uuid
      on conflict (institution_id, kind, subject_key) do update
        set content_sha256 = excluded.content_sha256, last_op = excluded.last_op, last_batch_id = excluded.last_batch_id, student_id = excluded.student_id,
            status = 'sent', remarks = null, updated_at = now()`)
    const row = (await tx.execute(sql`select row_count, jsonb_array_length(blocked) as blocked from regulator_nad_batches where id = ${batchId}::uuid`)).rows[0] as { row_count: number; blocked: number }
    await auditReg(tx, actor, tenant, 'nad.batch_uploaded', 'regulator_nad_batches', batchId, 'Marked a NAD batch uploaded', { batchId, kind: b.kind, rows: row.row_count, blocked: row.blocked, trial: false })
    return { id: batchId, status: 'uploaded' }
  }).catch(nadStateError)
}

/**
 * Close an uploaded batch without a status file, so a missing NAD report never blocks the next batch (decision 2170).
 * Rows with no answer keep their record status `sent`.
 */
export async function closeBatch(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = closeBatchSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const b = await lockedBatch(tx, tenant, data.batchId)
    if (b.status !== 'uploaded') throw new RegulatorError(409, 'nad_batch_state', 'Only a batch that was uploaded can be closed.')
    await tx.execute(sql`update regulator_nad_batches set status = 'closed', closed_at = now() where id = ${data.batchId}::uuid`)
    await auditReg(tx, actor, tenant, 'nad.batch_closed', 'regulator_nad_batches', data.batchId, `Closed a NAD batch without a status file: ${data.reason}`, { batchId: data.batchId, kind: b.kind })
    return { id: data.batchId, status: 'closed' }
  }).catch(nadStateError)
}

/** What NAD answered for one record, in the open uploaded batch of a kind: a status file's rows (decision 2171). */
export async function applyResult(
  tx: Tx,
  tenant: string,
  r: { kind: 'marksheet' | 'certificate'; matchKey: string; status: 'accepted' | 'rejected'; remarks: string | null },
): Promise<string> {
  await tx.execute(lockKey(tenant, r.kind))
  const hit = await tx.execute(sql`
    select r.batch_id, r.subject_key, r.op, r.status from regulator_nad_batch_rows r join regulator_nad_batches b on b.id = r.batch_id
     where b.kind = ${r.kind} and b.status = 'uploaded' and not b.trial and r.match_key = ${r.matchKey}`)
  const row = hit.rows[0] as { batch_id: string; subject_key: string; op: Op; status: string | null } | undefined
  if (!row) throw new RegulatorError(404, 'not_found', 'not in the uploaded batch')
  await tx.execute(sql`update regulator_nad_batch_rows set status = ${r.status}, remarks = ${r.remarks} where batch_id = ${row.batch_id}::uuid and subject_key = ${row.subject_key}`)
  await tx.execute(sql`update regulator_nad_records set status = ${r.status}, remarks = ${r.remarks}, updated_at = now() where kind = ${r.kind} and subject_key = ${row.subject_key}`)
  if (r.status === 'rejected' && row.op === 'C' && row.status !== 'rejected') await alertCancellation(tx, tenant, row.subject_key, r.matchKey)
  return row.batch_id
}

/** From the third rejection of one cancellation, tell the administrators: the certificate is still live at NAD (decision 2196). */
async function alertCancellation(tx: Tx, tenant: string, subjectKey: string, serial: string) {
  const n = (await tx.execute(sql`
    select count(*)::int as n from regulator_nad_batch_rows r join regulator_nad_batches b on b.id = r.batch_id
     where b.kind = 'certificate' and r.subject_key = ${subjectKey} and r.op = 'C' and r.status = 'rejected'`)).rows[0] as { n: number }
  if (n.n < 3 || !(await hasTable(tx, 'notifications'))) return
  const admins = await tx.execute(sql`select id from users where role in ('institution_admin', 'super_admin') and erased_at is null`)
  await notify(tx, tenant, {
    userIds: (admins.rows as { id: string }[]).map((a) => a.id),
    moduleId: 'regulator',
    title: 'NAD keeps rejecting a cancellation',
    body: `The cancellation of certificate ${serial} has been rejected ${n.n} times. The certificate is still live at NAD: check the reason in the status file and raise it with NAD.`,
    link: '/m/regulator/nad',
  })
}

/** Close every batch of this file whose rows all have an answer now. */
export async function closeAnswered(tx: Tx, actor: Actor, tenant: string, batchIds: readonly string[]) {
  for (const id of batchIds) {
    const open = await tx.execute(sql`select 1 from regulator_nad_batch_rows where batch_id = ${id}::uuid and status is null limit 1`)
    if (open.rows.length) continue
    const done = await tx.execute(sql`update regulator_nad_batches set status = 'closed', closed_at = now() where id = ${id}::uuid and status = 'uploaded' returning kind`)
    const kind = (done.rows[0] as { kind: string } | undefined)?.kind
    if (kind) await auditReg(tx, actor, tenant, 'nad.batch_closed', 'regulator_nad_batches', id, 'Closed a NAD batch: every row has an answer', { batchId: id, kind })
  }
}

export async function listBatches(actor: Actor) {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const r = await tx.execute(sql`
      select b.id, b.kind, b.trial, b.status, b.file_name, b.file_sha256, b.row_count, jsonb_array_length(b.blocked) as blocked, b.built_at, b.uploaded_at, b.closed_at, t.code as term_code
        from regulator_nad_batches b left join academic_terms t on t.id = b.term_id order by b.built_at desc, b.id limit 200`)
    return r.rows as { id: string; kind: string; trial: boolean; status: string; file_name: string; file_sha256: string; row_count: number; blocked: number; built_at: Date; uploaded_at: Date | null; closed_at: Date | null; term_code: string | null }[]
  })
}

/** The file as built. Every download is audited (NEW-1203). */
export async function batchFile(actor: Actor, batchId: string): Promise<{ bytes: Uint8Array; fileName: string; type: string }> {
  const tenant = requireAdmin(actor)
  const id = batchRefSchema.parse({ batchId }).batchId
  return withTenant(tenant, async (tx) => {
    const r = await tx.execute(sql`select file_bytes, file_name, kind, row_count, trial from regulator_nad_batches where id = ${id}::uuid`)
    const row = r.rows[0] as { file_bytes: Buffer; file_name: string; kind: string; row_count: number; trial: boolean } | undefined
    if (!row) throw new RegulatorError(404, 'not_found', 'no such batch')
    await auditReg(tx, actor, tenant, 'nad.batch_downloaded', 'regulator_nad_batches', id, 'Downloaded a NAD file', { batchId: id, kind: row.kind, rows: row.row_count, trial: row.trial })
    return { bytes: new Uint8Array(row.file_bytes), fileName: row.file_name, type: 'text/csv; charset=utf-8' }
  })
}

export async function batchBlocked(actor: Actor, batchId: string): Promise<Blocked[]> {
  const tenant = requireAdmin(actor)
  const id = batchRefSchema.parse({ batchId }).batchId
  return withTenant(tenant, async (tx) => {
    const r = await tx.execute(sql`select blocked from regulator_nad_batches where id = ${id}::uuid`)
    const row = r.rows[0] as { blocked: Blocked[] } | undefined
    if (!row) throw new RegulatorError(404, 'not_found', 'no such batch')
    return row.blocked
  })
}


/** What NAD holds for each record, newest first; `q` is an exact roll number or registration number (decision 2170). */
export async function listRecords(actor: Actor, q?: string) {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const r = await tx.execute(sql`
      select rec.kind, rec.subject_key, u.name, p.roll_no, rec.last_op, rec.status, rec.remarks, rec.updated_at
        from regulator_nad_records rec
        join users u on u.id = rec.student_id
        left join academic_student_profiles p on p.student_id = rec.student_id
       where ${q ? sql`(p.roll_key = ${q.toLowerCase()} or p.registration_key = ${q.toLowerCase()})` : sql`true`}
       order by rec.updated_at desc limit 200`)
    return r.rows as { kind: string; subject_key: string; name: string | null; roll_no: string | null; last_op: string; status: string; remarks: string | null; updated_at: Date }[]
  })
}
