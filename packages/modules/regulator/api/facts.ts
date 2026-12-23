import { eq, sql } from 'drizzle-orm'
import { users, withTenant } from '@campusos/db'
import { logSensitiveRead } from '@campusos/db/sensitive-reads'
import { ADMIN } from '@campusos/module-framework'
import { programs } from '@campusos/module-academic/schema'
import { accountHeads, intakes, posts, programFacts, progressions, staffFacts as staffFactsTable, studentFacts as studentFactsTable } from '../schema'
import { auditReg, hasTable, requireAdmin, requireMember, type Actor, type Tx } from './common'
import { RegulatorError } from './errors'
import {
  accountHeadSchema,
  deleteProgressionSchema,
  intakeSchema,
  postsSchema,
  programFactsSchema,
  progressionSchema,
  staffFactsSchema,
  studentFactsSchema,
} from './schemas'

export { cohortYearOf } from './cohort'

const PURPOSE = 'statutory return'

function rethrow(e: unknown, code: string, message: string): never {
  const pg = (e as { cause?: { code?: string; constraint?: string } }).cause
  if (pg?.code === '23505' && pg.constraint === 'regulator_student_facts_pen') throw new RegulatorError(409, 'pen_taken', 'That student code belongs to another student.')
  if (pg?.code === '23514' || pg?.code === '23505') throw new RegulatorError(409, code, message)
  throw e
}

/** The tenant read and the programme it names: a foreign id is 404, never a foreign key error (decision 2195). */
async function requireProgramme(tx: Tx, programId: string) {
  const [p] = await tx.select({ id: programs.id }).from(programs).where(eq(programs.id, programId))
  if (!p) throw new RegulatorError(404, 'not_found', 'no such programme')
}

async function requireStudent(tx: Tx, studentId: string) {
  const [u] = await tx.select({ role: users.role }).from(users).where(eq(users.id, studentId))
  if (!u || u.role !== 'student') throw new RegulatorError(404, 'no_such_student', 'no such student')
}

// --- students ----------------------------------------------------------------

const STUDENT_FIELDS = ['gender', 'nameAsAadhaar', 'religion', 'pwbd', 'disabilityCode', 'disabilityCertificate', 'disabilityPercent', 'nationality', 'domicileState', 'motherTongue', 'pen', 'rteAdmitted', 'bpl'] as const
type StudentRow = typeof studentFactsTable.$inferSelect

export type StudentFacts = Omit<StudentRow, 'institutionId' | 'updatedBy' | 'updatedAt'> & { recorded: boolean }

const blankStudent = (studentId: string): StudentFacts => ({
  studentId, gender: null, nameAsAadhaar: null, religion: null, pwbd: false, disabilityCode: null, disabilityCertificate: null,
  disabilityPercent: null, nationality: 'IN', domicileState: null, motherTongue: null, pen: null, rteAdmitted: false, bpl: false, recorded: false,
})

const shape = (r: StudentRow): StudentFacts => {
  const { institutionId: _i, updatedBy: _u, updatedAt: _a, ...rest } = r
  void _i; void _u; void _a
  return { ...rest, recorded: true }
}

/** The administrator's, or the student's own. Anyone else is refused; another person's read is logged (decision 2162). */
export async function studentFacts(actor: Actor, studentId: string): Promise<StudentFacts> {
  const tenant = requireMember(actor)
  const own = actor.id === studentId
  if (!own && !ADMIN.includes(actor.role)) throw new RegulatorError(403, 'forbidden', 'not permitted')
  return withTenant(tenant, async (tx) => {
    await requireStudent(tx, studentId)
    const [row] = await tx.select().from(studentFactsTable).where(eq(studentFactsTable.studentId, studentId))
    if (!own) {
      await logSensitiveRead(tx, { institutionId: tenant, readerId: actor.id, subjectId: studentId, moduleId: 'regulator', kind: 'regulator.facts', entity: 'regulator_student_facts', entityId: studentId, purpose: PURPOSE })
    }
    return row ? shape(row) : blankStudent(studentId)
  })
}

/** Keys present in the input overwrite; absent keys stay. Audited by field name, never by value (decision 2162). */
export async function saveStudentFacts(actor: Actor, input: unknown): Promise<StudentFacts> {
  const tenant = requireAdmin(actor)
  const data = studentFactsSchema.parse(input)
  const set: Record<string, unknown> = {}
  for (const k of STUDENT_FIELDS) {
    const v = data[k]
    if (v !== undefined) set[k] = k === 'nationality' && v === null ? 'IN' : v
  }
  // Not a person with a disability: the three disability fields go with the flag.
  if (set.pwbd === false) Object.assign(set, { disabilityCode: null, disabilityCertificate: null, disabilityPercent: null })
  return withTenant(tenant, async (tx) => {
    await requireStudent(tx, data.studentId)
    const [before] = await tx.select().from(studentFactsTable).where(eq(studentFactsTable.studentId, data.studentId)).for('update')
    const base = before ?? { ...blankStudent(data.studentId) }
    const changed = Object.keys(set).filter((k) => (base as Record<string, unknown>)[k] !== set[k])
    if (before && changed.length === 0) return shape(before)
    const [row] = before
      ? await tx.update(studentFactsTable).set({ ...set, updatedBy: actor.id, updatedAt: new Date() }).where(eq(studentFactsTable.studentId, data.studentId)).returning()
      : await tx.insert(studentFactsTable).values({ studentId: data.studentId, institutionId: tenant, ...set, updatedBy: actor.id }).returning()
    await auditReg(tx, actor, tenant, 'facts.updated', 'regulator_student_facts', data.studentId, `Updated statutory facts: ${changed.join(', ') || 'created'}`, { subjectId: data.studentId, fields: changed })
    return shape(row!)
  }).catch((e) => rethrow(e, 'invalid', 'those facts do not agree with each other'))
}

// --- staff -------------------------------------------------------------------

const STAFF_FIELDS = ['gender', 'socialCategory', 'religion', 'pwbd', 'highestQualification', 'isTeaching', 'appointment'] as const
type StaffRow = typeof staffFactsTable.$inferSelect
export type StaffFacts = Omit<StaffRow, 'institutionId' | 'updatedBy' | 'updatedAt'> & { recorded: boolean }

/** HR is a soft provider: the staff member is read by SQL when its table exists (decision 2160). */
async function hrStaff(tx: Tx, staffId: string): Promise<{ id: string; userId: string | null }> {
  if (!(await hasTable(tx, 'hr_staff'))) throw new RegulatorError(404, 'no_such_staff', 'no such staff member')
  const r = await tx.execute(sql`select id, user_id from hr_staff where id = ${staffId}::uuid`)
  const row = r.rows[0] as { id: string; user_id: string | null } | undefined
  if (!row) throw new RegulatorError(404, 'no_such_staff', 'no such staff member')
  return { id: row.id, userId: row.user_id }
}

const blankStaff = (staffId: string, userId: string | null): StaffFacts => ({
  staffId, userId, gender: null, socialCategory: null, religion: null, pwbd: false, highestQualification: null, isTeaching: false, appointment: null, recorded: false,
})

export async function staffFacts(actor: Actor, staffId: string): Promise<StaffFacts> {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const staff = await hrStaff(tx, staffId)
    const [row] = await tx.select().from(staffFactsTable).where(eq(staffFactsTable.staffId, staffId))
    if (staff.userId !== actor.id) {
      await logSensitiveRead(tx, { institutionId: tenant, readerId: actor.id, subjectId: staff.userId, moduleId: 'regulator', kind: 'regulator.facts', entity: 'regulator_staff_facts', entityId: staffId, purpose: PURPOSE })
    }
    if (!row) return blankStaff(staffId, staff.userId)
    const { institutionId: _i, updatedBy: _u, updatedAt: _a, ...rest } = row
    void _i; void _u; void _a
    return { ...rest, recorded: true }
  })
}

export async function saveStaffFacts(actor: Actor, input: unknown): Promise<StaffFacts> {
  const tenant = requireAdmin(actor)
  const data = staffFactsSchema.parse(input)
  const set: Record<string, unknown> = {}
  for (const k of STAFF_FIELDS) if (data[k] !== undefined) set[k] = data[k]
  return withTenant(tenant, async (tx) => {
    const staff = await hrStaff(tx, data.staffId)
    const [before] = await tx.select().from(staffFactsTable).where(eq(staffFactsTable.staffId, data.staffId)).for('update')
    const base = before ?? blankStaff(data.staffId, staff.userId)
    const changed = Object.keys(set).filter((k) => (base as Record<string, unknown>)[k] !== set[k])
    // The login is the HR record's, copied on every save.
    const [row] = before
      ? await tx.update(staffFactsTable).set({ ...set, userId: staff.userId, updatedBy: actor.id, updatedAt: new Date() }).where(eq(staffFactsTable.staffId, data.staffId)).returning()
      : await tx.insert(staffFactsTable).values({ staffId: data.staffId, institutionId: tenant, userId: staff.userId, ...set, updatedBy: actor.id }).returning()
    if (changed.length || !before) {
      await auditReg(tx, actor, tenant, 'facts.updated', 'regulator_staff_facts', data.staffId, `Updated statutory facts: ${changed.join(', ') || 'created'}`, { subjectId: staff.userId ?? data.staffId, fields: changed })
    }
    const { institutionId: _i, updatedBy: _u, updatedAt: _a, ...rest } = row!
    void _i; void _u; void _a
    return { ...rest, recorded: true }
  }).catch((e) => rethrow(e, 'invalid', 'those facts do not agree with each other'))
}

// --- programmes, intakes, posts ----------------------------------------------

export async function saveProgramFacts(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = programFactsSchema.parse(input)
  const { programId, ...rest } = data
  const set = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined))
  return withTenant(tenant, async (tx) => {
    await requireProgramme(tx, programId)
    const [row] = await tx
      .insert(programFacts)
      .values({ programId, institutionId: tenant, ...set })
      .onConflictDoUpdate({ target: programFacts.programId, set })
      .returning()
    await auditReg(tx, actor, tenant, 'programme_facts.saved', 'regulator_program_facts', programId, 'Saved how a programme is named on the returns', { programId, ...set })
    return row!
  })
}

export async function saveIntake(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = intakeSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    await requireProgramme(tx, data.programId)
    const [row] = await tx
      .insert(intakes)
      .values({ institutionId: tenant, ...data })
      .onConflictDoUpdate({ target: [intakes.programId, intakes.academicYear], set: { sanctioned: data.sanctioned } })
      .returning()
    await auditReg(tx, actor, tenant, 'intake.saved', 'regulator_intakes', data.programId, 'Saved a sanctioned intake', data)
    return row!
  })
}

export async function savePosts(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = postsSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(posts)
      .values({ institutionId: tenant, ...data })
      .onConflictDoUpdate({ target: [posts.institutionId, posts.academicYear], set: { sanctionedTeaching: data.sanctionedTeaching } })
      .returning()
    await auditReg(tx, actor, tenant, 'posts.saved', 'regulator_posts', String(data.academicYear), 'Saved sanctioned teaching posts', data)
    return row!
  })
}

// --- progressions ------------------------------------------------------------

/** The audit names the student, the year and the kind, never the detail (NEW-1216). */
export async function recordProgression(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = progressionSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    await requireStudent(tx, data.studentId)
    const [row] = await tx.insert(progressions).values({ institutionId: tenant, ...data, recordedBy: actor.id }).returning()
    await auditReg(tx, actor, tenant, 'progression.recorded', 'regulator_progressions', row!.id, 'Recorded what became of a student', { studentId: data.studentId, academicYear: data.academicYear, kind: data.kind })
    return row!
  })
}

export async function deleteProgression(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = deleteProgressionSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx.delete(progressions).where(eq(progressions.id, data.id)).returning()
    if (!row) throw new RegulatorError(404, 'not_found', 'no such record')
    await auditReg(tx, actor, tenant, 'progression.deleted', 'regulator_progressions', row.id, 'Removed what became of a student', { studentId: row.studentId, academicYear: row.academicYear, kind: row.kind })
    return row
  })
}

// --- account heads -----------------------------------------------------------

export async function saveAccountHead(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = accountHeadSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    if (!(await hasTable(tx, 'finance_accounts'))) throw new RegulatorError(404, 'not_found', 'no such account')
    const found = await tx.execute(sql`select 1 from finance_accounts where id = ${data.accountId}::uuid`)
    if (!found.rows.length) throw new RegulatorError(404, 'not_found', 'no such account')
    if (data.head === null) {
      await tx.delete(accountHeads).where(eq(accountHeads.accountId, data.accountId))
    } else {
      await tx.insert(accountHeads).values({ accountId: data.accountId, institutionId: tenant, head: data.head }).onConflictDoUpdate({ target: accountHeads.accountId, set: { head: data.head } })
    }
    await auditReg(tx, actor, tenant, 'account_head.saved', 'regulator_account_heads', data.accountId, 'Mapped a finance account to a return head', { accountId: data.accountId, head: data.head })
    return { accountId: data.accountId, head: data.head }
  })
}

// --- lists for the pages -----------------------------------------------------

// The list carries no sensitive field: reading one person's facts is logged, one at a time (decision 2162).
export async function listStudentFacts(actor: Actor, q?: string) {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const rows = await tx.execute(sql`
      select u.id, u.name, p.roll_no, (f.student_id is not null) as recorded
        from users u
        left join academic_student_profiles p on p.student_id = u.id
        left join regulator_student_facts f on f.student_id = u.id
       where u.role = 'student' and u.erased_at is null
         ${q ? sql`and (lower(u.name) like ${'%' + q.toLowerCase() + '%'} or lower(p.roll_no) = ${q.toLowerCase()})` : sql``}
       order by u.name limit 200`)
    return rows.rows as { id: string; name: string | null; roll_no: string | null; recorded: boolean }[]
  })
}

/** How many students there are and how many have facts recorded, for the hub. */
export async function countStudentFacts(actor: Actor): Promise<{ students: number; recorded: number }> {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const r = await tx.execute(sql`
      select count(*)::int as students, count(f.student_id)::int as recorded
        from users u left join regulator_student_facts f on f.student_id = u.id
       where u.role = 'student' and u.erased_at is null`)
    return r.rows[0] as { students: number; recorded: number }
  })
}

export async function listProgrammes(actor: Actor) {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const rows = await tx
      .select({ id: programs.id, code: programs.code, name: programs.name, level: programs.level, nirfType: programFacts.nirfType, aisheLevel: programFacts.aisheLevel, discipline: programFacts.discipline, udiseGrade: programFacts.udiseGrade, udiseStream: programFacts.udiseStream })
      .from(programs)
      .leftJoin(programFacts, eq(programFacts.programId, programs.id))
      .orderBy(programs.code)
    const years = await tx.select().from(intakes)
    return rows.map((r) => ({ ...r, intakes: years.filter((i) => i.programId === r.id).sort((a, b) => b.academicYear - a.academicYear).map((i) => `${i.academicYear}: ${i.sanctioned}`).join(', ') }))
  })
}

