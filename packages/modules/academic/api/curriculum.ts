import { assertCanAccessStudent } from '@campusos/module-framework'
import { and, asc, desc, eq, inArray, lte, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { users, withTenant } from '@campusos/db'
import {
  courseCompletions,
  courseEquivalences,
  courses,
  curricula,
  prerequisiteWaivers,
  prerequisites,
  programs,
  requirementCourses,
  requirements,
  studentPrograms,
} from '../schema'
import {
  AcademicError,
  requireReader,
  requireWriter,
  rethrowConflict,
  type Actor,
} from './operations'
import {
  addEquivalenceSchema,
  addPrerequisiteSchema,
  createCurriculumSchema,
  createRequirementSchema,
  declareProgramSchema,
  endStudentProgramSchema,
  eligibilitySchema,
  exitOptionsQuerySchema,
  exitWithAwardSchema,
  reenterProgrammeSchema,
  recordCompletionSchema,
  studentRefSchema,
  waivePrerequisiteSchema,
  type CurriculumAudit,
  type Eligibility,
} from './schemas'
import { todayIST } from './promotion'
import { auditCurriculumWithin } from './records'
import { auditAcademic } from './structural-audit'

/**
 * The half of the academic core a registrar works from: what a degree requires,
 * what a course requires, which of those a named person was excused from, and
 * what a student has actually passed.
 *
 * Kept beside operations.ts rather than inside it because the two are read at
 * different times -- one builds the timetable, the other answers questions
 * about a student -- and because a 700-line file is a file nobody opens.
 */

/** A student's record: the student, and whoever canAccessStudent relates to them (SEC-07). */
async function requireStudentView(actor: Actor, studentId: string): Promise<string> {
  const tenant = requireReader(actor)
  await withTenant(tenant, (tx) => assertCanAccessStudent(tx, actor, studentId, 'academic_record'))
  return tenant
}

// --- curricula -------------------------------------------------------------

export async function createCurriculum(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createCurriculumSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(curricula)
      .values({ institutionId: tenant, ...data })
      .onConflictDoNothing()
      .returning()
    if (!row) {
      throw new AcademicError(
        409,
        'exists',
        'that programme already has a curriculum for that catalogue year',
      )
    }
    await auditAcademic(tx, actor, tenant, 'curriculum.created', 'academic_curricula', row.id, 'Created curriculum', {
      programId: row.programId,
      catalogYear: row.catalogYear,
      totalCredits: row.totalCredits,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'curriculum rejected by a constraint'))
}

/**
 * A requirement and the courses that can satisfy it, in one call: a bucket with
 * no courses and no `open` kind is a rule nobody can meet, so writing them
 * separately only creates a window in which the curriculum is wrong.
 */
export async function createRequirement(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createRequirementSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(requirements)
      .values({
        institutionId: tenant,
        curriculumId: data.curriculumId,
        code: data.code,
        title: data.title,
        kind: data.kind,
        minCredits: data.minCredits ?? 0,
        minCourses: data.minCourses ?? 0,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) {
      throw new AcademicError(409, 'exists', 'that requirement code is already in this curriculum')
    }

    if (data.courseIds.length > 0) {
      await tx.insert(requirementCourses).values(
        data.courseIds.map((courseId) => ({
          institutionId: tenant,
          requirementId: row.id,
          courseId,
        })),
      )
    }
    await auditAcademic(tx, actor, tenant, 'requirement.created', 'academic_requirements', row.id, 'Created curriculum requirement', {
      curriculumId: row.curriculumId,
      code: row.code,
      kind: row.kind,
      minCredits: row.minCredits,
      minCourses: row.minCourses,
      courseIds: data.courseIds,
    })
    return { ...row, courseIds: data.courseIds }
  }).catch((e) => rethrowConflict(e, 'invalid', 'requirement rejected by a constraint'))
}

export async function listCurricula(actor: Actor) {
  const tenant = requireReader(actor)
  return withTenant(tenant, async (tx) => {
    const rows = await tx
      .select({
        id: curricula.id,
        programId: curricula.programId,
        programCode: programs.code,
        programName: programs.name,
        catalogYear: curricula.catalogYear,
        totalCredits: curricula.totalCredits,
        isActive: curricula.isActive,
      })
      .from(curricula)
      .innerJoin(programs, eq(programs.id, curricula.programId))
      .orderBy(programs.code, curricula.catalogYear)

    const reqs = await tx
      .select({
        id: requirements.id,
        curriculumId: requirements.curriculumId,
        code: requirements.code,
        title: requirements.title,
        kind: requirements.kind,
        minCredits: requirements.minCredits,
        minCourses: requirements.minCourses,
      })
      .from(requirements)
      .orderBy(requirements.code)

    return rows.map((c) => ({
      ...c,
      requirements: reqs.filter((r) => r.curriculumId === c.id),
    }))
  })
}

// --- the prerequisite graph ------------------------------------------------

export async function addPrerequisite(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = addPrerequisiteSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(prerequisites)
      .values({
        institutionId: tenant,
        courseId: data.courseId,
        requiresCourseId: data.requiresCourseId,
        kind: data.kind,
        minGradePoints: data.minGradePoints ?? null,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new AcademicError(409, 'exists', 'that prerequisite is already recorded')
    await auditAcademic(tx, actor, tenant, 'prerequisite.added', 'academic_prerequisites', row.id, 'Added prerequisite', {
      courseId: row.courseId,
      requiresCourseId: row.requiresCourseId,
      kind: row.kind,
      minGradePoints: row.minGradePoints,
    })
    return row
  }).catch((e) =>
    // The cycle trigger raises 23514, which rethrowConflict turns into a 409.
    rethrowConflict(e, 'cycle', 'that prerequisite closes a loop in the chain'),
  )
}

export async function addEquivalence(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = addEquivalenceSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(courseEquivalences)
      .values({ institutionId: tenant, ...data })
      .onConflictDoNothing()
      .returning({ courseId: courseEquivalences.courseId, equivalentCourseId: courseEquivalences.equivalentCourseId })
    if (row) {
      await auditAcademic(tx, actor, tenant, 'course.equivalence_added', 'academic_course_equivalences', row.courseId, 'Added course equivalence', {
        equivalentCourseId: row.equivalentCourseId,
      })
    }
  }).catch((e) => rethrowConflict(e, 'invalid', 'equivalence rejected by a constraint'))
}

/**
 * The override. Blanket when no single prerequisite is named, which is what a
 * dean's letter usually amounts to; otherwise one edge, which is the more
 * honest version and the one a degree audit can explain.
 */
export async function waivePrerequisite(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = waivePrerequisiteSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(prerequisiteWaivers)
      .values({
        institutionId: tenant,
        studentId: data.studentId,
        courseId: data.courseId,
        requiresCourseId: data.requiresCourseId ?? null,
        reason: data.reason,
        approvedBy: actor.id,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new AcademicError(409, 'exists', 'that waiver is already on file')
    await auditAcademic(tx, actor, tenant, 'prerequisite.waived', 'academic_prerequisite_waivers', row.id, 'Approved prerequisite waiver', {
      studentId: row.studentId,
      courseId: row.courseId,
      requiresCourseId: row.requiresCourseId,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'waiver rejected by a constraint'))
}

// --- a student's programmes ------------------------------------------------

export async function declareProgram(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = declareProgramSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [student] = await tx
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, data.studentId))
    if (!student) throw new AcademicError(404, 'no_such_user', 'no such user')
    if (student.role !== 'student') {
      throw new AcademicError(400, 'not_a_student', 'only a student reads for a degree')
    }

    // A second degree is a second declaration, so which one leads has to be
    // settled here rather than by whichever insert lost the race to the
    // partial unique index.
    let previousPrimaryId: string | null = null
    if (data.isPrimary) {
      const [demoted] = await tx
        .update(studentPrograms)
        .set({ isPrimary: false })
        .where(
          and(
            eq(studentPrograms.studentId, data.studentId),
            eq(studentPrograms.status, 'active'),
            eq(studentPrograms.isPrimary, true),
          ),
        )
        .returning({ id: studentPrograms.id })
      previousPrimaryId = demoted?.id ?? null
    }

    const [row] = await tx
      .insert(studentPrograms)
      .values({
        institutionId: tenant,
        studentId: data.studentId,
        programId: data.programId,
        curriculumId: data.curriculumId ?? null,
        isPrimary: data.isPrimary,
        ...(data.declaredOn ? { declaredOn: data.declaredOn } : {}),
      })
      .onConflictDoNothing()
      .returning()
    if (!row) {
      throw new AcademicError(409, 'exists', 'that student is already reading that programme')
    }
    await auditAcademic(tx, actor, tenant, 'programme.declared', 'academic_student_programs', row.id, 'Declared student programme', {
      studentId: row.studentId,
      programId: row.programId,
      curriculumId: row.curriculumId,
      declaredOn: row.declaredOn,
      isPrimary: row.isPrimary,
      previousPrimaryId,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'declaration rejected by a constraint'))
}

/**
 * Leaving a programme, by whichever door. Never a delete: a withdrawal is part
 * of the record, and the transcript has to be able to say what happened.
 */
export async function endStudentProgram(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = endStudentProgramSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .update(studentPrograms)
      .set({
        status: data.status,
        endedOn: data.endedOn ?? new Date().toISOString().slice(0, 10),
        isPrimary: false,
      })
      .where(
        and(
          eq(studentPrograms.id, data.studentProgramId),
          eq(studentPrograms.status, 'active'),
        ),
      )
      .returning()
    if (!row) {
      throw new AcademicError(404, 'not_active', 'no live declaration with that id')
    }
    await auditAcademic(tx, actor, tenant, 'programme.ended', 'academic_student_programs', row.id, 'Ended student programme', {
      studentId: row.studentId,
      programId: row.programId,
      status: row.status,
      endedOn: row.endedOn,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'rejected by a constraint'))
}

export async function listStudentPrograms(actor: Actor, input: unknown) {
  const studentId = studentRefSchema.parse(input ?? {}).studentId ?? actor.id
  const tenant = await requireStudentView(actor, studentId)
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: studentPrograms.id,
        programId: studentPrograms.programId,
        programCode: programs.code,
        programName: programs.name,
        curriculumId: studentPrograms.curriculumId,
        status: studentPrograms.status,
        isPrimary: studentPrograms.isPrimary,
        declaredOn: studentPrograms.declaredOn,
        endedOn: studentPrograms.endedOn,
      })
      .from(studentPrograms)
      .innerJoin(programs, eq(programs.id, studentPrograms.programId))
      .where(eq(studentPrograms.studentId, studentId))
      .orderBy(studentPrograms.declaredOn),
  )
}

// --- what a student has done -----------------------------------------------

/**
 * One row of a student's record. Written here by hand for transfer credit, and
 * by the examinations module when a result is finalised -- same table either
 * way, because the prerequisite check and the degree audit must not have to ask
 * where a pass came from.
 *
 * Credits default to the course's current value and are then frozen on the row:
 * re-pricing a course in credits next year must not rewrite what was earned.
 */
export async function recordCompletion(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = recordCompletionSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [course] = await tx
      .select({ credits: courses.credits })
      .from(courses)
      .where(eq(courses.id, data.courseId))
    if (!course) throw new AcademicError(404, 'no_such_course', 'no such course')

    if (data.source === 'transfer' && data.termId) {
      throw new AcademicError(
        400,
        'transfer_has_no_term',
        'a transferred course was not earned in one of our terms',
      )
    }

    const [row] = await tx
      .insert(courseCompletions)
      .values({
        institutionId: tenant,
        studentId: data.studentId,
        courseId: data.courseId,
        termId: data.termId ?? null,
        credits: data.credits ?? course.credits,
        gradePoints: data.gradePoints ?? null,
        gradeLabel: data.gradeLabel ?? null,
        passed: data.passed,
        source: data.source,
        note: data.note ?? null,
        recordedBy: actor.id,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) {
      throw new AcademicError(
        409,
        'exists',
        'that attempt is already on the record for that term',
      )
    }
    await auditAcademic(tx, actor, tenant, 'completion.recorded', 'academic_course_completions', row.id, 'Recorded course completion', {
      studentId: row.studentId,
      courseId: row.courseId,
      termId: row.termId,
      source: row.source,
      credits: row.credits,
      gradePoints: row.gradePoints,
      gradeLabel: row.gradeLabel,
      passed: row.passed,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'completion rejected by a constraint'))
}

export async function listCompletions(actor: Actor, input: unknown) {
  const studentId = studentRefSchema.parse(input ?? {}).studentId ?? actor.id
  const tenant = await requireStudentView(actor, studentId)
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: courseCompletions.id,
        courseId: courseCompletions.courseId,
        courseCode: courses.code,
        courseTitle: courses.title,
        termId: courseCompletions.termId,
        credits: courseCompletions.credits,
        gradePoints: courseCompletions.gradePoints,
        gradeLabel: courseCompletions.gradeLabel,
        passed: courseCompletions.passed,
        source: courseCompletions.source,
        note: courseCompletions.note,
      })
      .from(courseCompletions)
      .innerJoin(courses, eq(courses.id, courseCompletions.courseId))
      .where(eq(courseCompletions.studentId, studentId))
      .orderBy(courses.code),
  )
}

// --- eligibility -----------------------------------------------------------

/**
 * May this student take that course?
 *
 * Four things decide it, and the answer names which:
 *
 *   * a pass on the required course, or on anything cross-listed with it or
 *     accepted as equivalent to it
 *   * a minimum grade, when the calendar states one. A pass carrying no grade
 *     at all -- which is most transfer credit -- does not clear a stated
 *     minimum: there is nothing to compare, and inventing a comparison is how a
 *     registrar ends up defending a number they never entered. It needs a
 *     waiver, which is a person's name against a reason.
 *   * a waiver, blanket or on one edge
 *   * corequisites, which are reported rather than enforced: they may be taken
 *     alongside, and whether one actually was is registration's question, not
 *     this one's.
 */
export async function checkEligibility(actor: Actor, input: unknown): Promise<Eligibility> {
  const data = eligibilitySchema.parse(input)
  const tenant = await requireStudentView(actor, data.studentId)

  return withTenant(tenant, async (tx) => {
    const [course] = await tx
      .select({ id: courses.id, code: courses.code, title: courses.title })
      .from(courses)
      .where(eq(courses.id, data.courseId))
    if (!course) throw new AcademicError(404, 'no_such_course', 'no such course')

    const edges = await tx
      .select({
        requiresCourseId: prerequisites.requiresCourseId,
        kind: prerequisites.kind,
        minGradePoints: prerequisites.minGradePoints,
        code: courses.code,
        title: courses.title,
      })
      .from(prerequisites)
      .innerJoin(courses, eq(courses.id, prerequisites.requiresCourseId))
      .where(eq(prerequisites.courseId, data.courseId))

    if (edges.length === 0) {
      return {
        courseId: course.id,
        courseCode: course.code,
        eligible: true,
        missing: [],
        corequisites: [],
      }
    }

    const waivers = await tx
      .select({ requiresCourseId: prerequisiteWaivers.requiresCourseId })
      .from(prerequisiteWaivers)
      .where(
        and(
          eq(prerequisiteWaivers.studentId, data.studentId),
          eq(prerequisiteWaivers.courseId, data.courseId),
        ),
      )
    const blanket = waivers.some((w) => w.requiresCourseId === null)
    const waived = new Set(waivers.map((w) => w.requiresCourseId).filter(Boolean) as string[])

    const wanted = edges.map((e) => e.requiresCourseId)
    // Cross-listing works in both directions, and the registrar states it once.
    const sameAs = await tx
      .select({
        courseId: courseEquivalences.courseId,
        equivalentCourseId: courseEquivalences.equivalentCourseId,
      })
      .from(courseEquivalences)
      .where(
        or(
          inArray(courseEquivalences.courseId, wanted),
          inArray(courseEquivalences.equivalentCourseId, wanted),
        ),
      )
    const standsFor = (required: string): string[] => [
      required,
      ...sameAs
        .filter((e) => e.courseId === required || e.equivalentCourseId === required)
        .map((e) => (e.courseId === required ? e.equivalentCourseId : e.courseId)),
    ]

    const passes = await tx
      .select({
        courseId: courseCompletions.courseId,
        gradePoints: courseCompletions.gradePoints,
      })
      .from(courseCompletions)
      .where(
        and(
          eq(courseCompletions.studentId, data.studentId),
          eq(courseCompletions.passed, true),
        ),
      )

    const best = (courseIds: string[]): { passed: boolean; points: number | null } => {
      const mine = passes.filter((p) => courseIds.includes(p.courseId))
      if (mine.length === 0) return { passed: false, points: null }
      const graded = mine
        .map((p) => (p.gradePoints === null ? null : Number(p.gradePoints)))
        .filter((n): n is number => n !== null)
      return { passed: true, points: graded.length > 0 ? Math.max(...graded) : null }
    }

    const missing: Eligibility['missing'] = []
    const corequisites: Eligibility['corequisites'] = []

    for (const edge of edges) {
      const need = edge.minGradePoints === null ? null : Number(edge.minGradePoints)
      const got = best(standsFor(edge.requiresCourseId))
      const met =
        got.passed && (need === null || (got.points !== null && got.points >= need))

      if (met) continue
      if (blanket || waived.has(edge.requiresCourseId)) continue

      const why = !got.passed
        ? ('not_passed' as const)
        : got.points === null
          ? ('no_grade_on_record' as const)
          : ('below_minimum' as const)

      const entry = {
        courseId: edge.requiresCourseId,
        courseCode: edge.code,
        courseTitle: edge.title,
        minGradePoints: edge.minGradePoints,
        reason: why,
      }
      if (edge.kind === 'corequisite') corequisites.push(entry)
      else missing.push(entry)
    }

    return {
      courseId: course.id,
      courseCode: course.code,
      eligible: missing.length === 0,
      missing,
      corequisites,
    }
  })
}

/** Every prerequisite edge in the institution, for the curriculum page. */
export async function listPrerequisites(actor: Actor) {
  const tenant = requireReader(actor)
  const required = alias(courses, 'required')
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: prerequisites.id,
        courseCode: courses.code,
        courseTitle: courses.title,
        requiresCode: required.code,
        requiresTitle: required.title,
        kind: prerequisites.kind,
        minGradePoints: prerequisites.minGradePoints,
      })
      .from(prerequisites)
      .innerJoin(courses, eq(courses.id, prerequisites.courseId))
      .innerJoin(required, eq(required.id, prerequisites.requiresCourseId))
      .orderBy(courses.code, required.code),
  )
}

/** Waivers on file, newest first: the exceptions register. */
export async function listWaivers(actor: Actor) {
  const tenant = requireWriter(actor)
  const required = alias(courses, 'required')
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: prerequisiteWaivers.id,
        studentId: prerequisiteWaivers.studentId,
        studentName: users.name,
        courseCode: courses.code,
        requiresCode: required.code,
        reason: prerequisiteWaivers.reason,
        approvedBy: prerequisiteWaivers.approvedBy,
        createdAt: prerequisiteWaivers.createdAt,
      })
      .from(prerequisiteWaivers)
      .innerJoin(users, eq(users.id, prerequisiteWaivers.studentId))
      .innerJoin(courses, eq(courses.id, prerequisiteWaivers.courseId))
      // Left, because a blanket waiver names no single prerequisite.
      .leftJoin(required, eq(required.id, prerequisiteWaivers.requiresCourseId))
      .orderBy(desc(prerequisiteWaivers.createdAt)),
  )
}

// --- exit awards (P3-01b, decisions 2155 to 2158) ----------------------------

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

/** What the audit leaves outstanding, as the codes the office reads. */
function shortOf(audit: CurriculumAudit): string[] {
  const codes = audit.requirements.filter((r) => !r.satisfied).map((r) => r.code)
  if (!codes.length && !audit.complete) codes.push('TOTAL_CREDITS')
  return codes
}

/**
 * The exit programme's curriculum for a student whose degree is held to `parentCurriculumId`: the active one with
 * the greatest catalogue year not after the parent's, else (the parent names none) the greatest active one.
 */
async function exitCurriculumFor(tx: Tx, exitProgramId: string, parentCurriculumId: string | null): Promise<string | null> {
  let year: number | null = null
  if (parentCurriculumId) {
    const [p] = await tx.select({ catalogYear: curricula.catalogYear }).from(curricula).where(eq(curricula.id, parentCurriculumId))
    year = p?.catalogYear ?? null
  }
  const [row] = await tx
    .select({ id: curricula.id })
    .from(curricula)
    .where(and(eq(curricula.programId, exitProgramId), eq(curricula.isActive, true), year === null ? undefined : lte(curricula.catalogYear, year)))
    .orderBy(desc(curricula.catalogYear))
    .limit(1)
  return row?.id ?? null
}

/** A revised mark awaiting re-finalisation anywhere in the student's record (decision 2156). Examinations is not bundled here. */
async function marksPending(tx: Tx, studentId: string): Promise<boolean> {
  const present = await tx.execute(sql`select to_regclass('public.exam_marks') is not null as present`)
  if (!(present.rows[0] as { present: boolean }).present) return false
  const res = await tx.execute(sql`select exists (select 1 from exam_marks m where m.needs_recompute and m.student_id = ${studentId}) as pending`)
  return (res.rows[0] as { pending: boolean }).pending
}

export interface ExitOption {
  programId: string
  code: string
  name: string
  exitAfterTerms: number
  curriculumId: string | null
  complete: boolean
  creditsEarned: number | null
  creditsRemaining: number | null
  shortOf: string[]
}

/** What this student could leave with now, and what each would still need. */
export async function exitOptions(actor: Actor, input: unknown): Promise<ExitOption[]> {
  const data = exitOptionsQuerySchema.parse(input)
  const tenant = requireReader(actor)
  return withTenant(tenant, async (tx) => {
    const [decl] = await tx.select().from(studentPrograms).where(eq(studentPrograms.id, data.studentProgramId))
    if (!decl) throw new AcademicError(404, 'not_found', 'no such declaration')
    await assertCanAccessStudent(tx, actor, decl.studentId, 'academic_record')
    const exits = await tx.select().from(programs).where(eq(programs.exitOfProgramId, decl.programId)).orderBy(asc(programs.exitAfterTerms), asc(programs.code))
    const out: ExitOption[] = []
    for (const e of exits) {
      const curriculumId = await exitCurriculumFor(tx, e.id, decl.curriculumId)
      const audit = curriculumId ? await auditCurriculumWithin(tx, decl.studentId, curriculumId) : null
      out.push({
        programId: e.id,
        code: e.code,
        name: e.name,
        exitAfterTerms: e.exitAfterTerms!,
        curriculumId,
        complete: audit?.complete ?? false,
        creditsEarned: audit?.creditsEarned ?? null,
        creditsRemaining: audit?.creditsRemaining ?? null,
        shortOf: audit ? shortOf(audit) : ['CURRICULUM'],
      })
    }
    return out
  })
}

/**
 * Leave a programme with an award it contains (decision 2156): the parent declaration is withdrawn and the
 * exit award is recorded as a completed declaration of no length, so it is never billed or counted as enrolled.
 * The certificate itself is issued later through ceremonies, behind its usual clearance.
 */
export async function exitWithAward(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = exitWithAwardSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [decl] = await tx
      .select()
      .from(studentPrograms)
      .where(and(eq(studentPrograms.id, data.studentProgramId), eq(studentPrograms.status, 'active')))
      .for('update')
    if (!decl) throw new AcademicError(404, 'not_active', 'no live declaration with that id')

    const [exit] = await tx.select().from(programs).where(eq(programs.id, data.exitProgramId))
    if (!exit) throw new AcademicError(404, 'not_found', 'no such programme')
    if (exit.exitOfProgramId !== decl.programId) {
      throw new AcademicError(409, 'not_an_exit_of_programme', 'That programme is not an exit award of the programme the student is reading.')
    }
    const curriculumId = await exitCurriculumFor(tx, exit.id, decl.curriculumId)
    if (!curriculumId) throw new AcademicError(409, 'exit_curriculum_missing', 'That exit award has no curriculum for this student\'s catalogue year.')

    const endedOn = data.endedOn ?? todayIST()
    if (endedOn < decl.declaredOn) throw new AcademicError(400, 'invalid', 'the exit cannot be before the programme was declared')
    if (endedOn > todayIST()) throw new AcademicError(400, 'invalid', 'the exit cannot be dated in the future')
    // A term belongs to the programme whose dates contain its last day (decision 2168): none would contain it (NEW-1251).
    const stranded = await tx.execute(sql`select 1 from academic_course_completions c join academic_terms t on t.id = c.term_id
      where c.student_id = ${decl.studentId} and c.source = 'internal' and t.ends_on >= ${endedOn}::date limit 1`)
    if (stranded.rows.length) throw new AcademicError(400, 'invalid', 'the exit must be dated after the last term the student has completions in')

    if (await marksPending(tx, decl.studentId)) {
      throw new AcademicError(409, 'marks_recompute_required', 'A revised mark is awaiting re-finalisation.')
    }
    const audit = await auditCurriculumWithin(tx, decl.studentId, curriculumId)
    if (!audit.complete) {
      throw new AcademicError(409, 'exit_not_earned', 'The exit award\'s curriculum is not yet met.', {
        shortOf: shortOf(audit),
        creditsEarned: audit.creditsEarned,
        totalCredits: audit.totalCredits,
      })
    }

    const [parent] = await tx
      .update(studentPrograms)
      .set({ status: 'withdrawn', endedOn, isPrimary: false })
      .where(eq(studentPrograms.id, decl.id))
      .returning()
    const [award] = await tx
      .insert(studentPrograms)
      .values({
        institutionId: tenant,
        studentId: decl.studentId,
        programId: exit.id,
        curriculumId,
        status: 'completed',
        isPrimary: false,
        declaredOn: endedOn,
        endedOn,
      })
      .returning()
    await auditAcademic(tx, actor, tenant, 'programme.exited', 'academic_student_programs', decl.id, data.reason, {
      studentId: decl.studentId,
      parentStudentProgramId: decl.id,
      parentProgramId: decl.programId,
      exitStudentProgramId: award!.id,
      exitProgramId: exit.id,
      curriculumId,
      endedOn,
    })
    return { parent: parent!, exit: award! }
  }).catch((e) => rethrowConflict(e, 'invalid', 'exit rejected by a constraint'))
}

/**
 * Come back to the parent programme after an exit (decision 2158). Completions are per student, so every credit
 * earned counts again with no copy. Allowed until seven years after the student's first declaration of the parent
 * programme, in any status, so a returning student cannot restart the window.
 */
export async function reenterProgramme(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = reenterProgrammeSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [award] = await tx
      .select()
      .from(studentPrograms)
      .where(and(eq(studentPrograms.id, data.exitStudentProgramId), eq(studentPrograms.status, 'completed')))
      .for('update')
    if (!award) throw new AcademicError(404, 'not_found', 'no such completed declaration')
    const [exit] = await tx.select().from(programs).where(eq(programs.id, award.programId))
    if (!exit?.exitOfProgramId) {
      throw new AcademicError(409, 'not_an_exit_of_programme', 'That declaration is not an exit award.')
    }
    const parentId = exit.exitOfProgramId
    const mine = await tx
      .select()
      .from(studentPrograms)
      .where(and(eq(studentPrograms.studentId, award.studentId), eq(studentPrograms.programId, parentId)))
      .orderBy(desc(studentPrograms.endedOn), desc(studentPrograms.createdAt))
    if (mine.some((d) => d.status === 'active')) {
      throw new AcademicError(409, 'exists', 'that student is already reading that programme')
    }
    const today = todayIST()
    const first = mine.reduce((m, d) => (d.declaredOn < m ? d.declaredOn : m), today)
    const [lim] = (await tx.execute(sql`select (${first}::date + interval '7 years')::date::text as last_day`)).rows as { last_day: string }[]
    if (today > lim!.last_day) {
      throw new AcademicError(409, 'reentry_window_closed', 'That student left more than seven years after first reading this programme; re-entry is closed.')
    }
    const lastLeft = mine.find((d) => d.status === 'withdrawn') ?? mine[0]
    await tx
      .update(studentPrograms)
      .set({ isPrimary: false })
      .where(and(eq(studentPrograms.studentId, award.studentId), eq(studentPrograms.status, 'active'), eq(studentPrograms.isPrimary, true)))
    const [row] = await tx
      .insert(studentPrograms)
      .values({
        institutionId: tenant,
        studentId: award.studentId,
        programId: parentId,
        curriculumId: lastLeft?.curriculumId ?? null,
        isPrimary: true,
        declaredOn: today,
      })
      .returning()
    await auditAcademic(tx, actor, tenant, 'programme.reentered', 'academic_student_programs', row!.id, data.reason, {
      studentId: award.studentId,
      exitStudentProgramId: award.id,
      programId: parentId,
      curriculumId: row!.curriculumId,
      declaredOn: today,
    })
    return row!
  }).catch((e) => rethrowConflict(e, 'exists', 'that student is already reading that programme'))
}
