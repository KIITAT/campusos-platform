import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { users, withTenant } from '@campusos/db'
import { ADMIN, STAFF, TEACHING, type Role, type ViewerScope } from '@campusos/module-framework'
import {
  courses,
  departments,
  offerings,
  programs,
  rooms,
  sectionMembers,
  sections,
  slots,
  terms,
} from '../schema'
import {
  addSectionMemberSchema,
  createCourseSchema,
  createDepartmentSchema,
  createOfferingSchema,
  createProgramSchema,
  createRoomSchema,
  createSectionSchema,
  createSlotSchema,
  createTermSchema,
  setClassTeacherSchema,
  setCurrentTermSchema,
  setDepartmentHeadSchema,
  setProgramExitSchema,
  setTermCalendarSchema,
  type Timetable,
} from './schemas'
import { auditAcademic } from './structural-audit'

/**
 * Every operation checks its own authorisation and runs inside withTenant(), so
 * cross-tenant access is prevented by RLS rather than by a WHERE clause any of
 * these could forget.
 */

export interface Actor extends ViewerScope {
  id: string
  email?: string | null
  role: Role
  institutionId: string | null
}

export class AcademicError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message)
  }
}

/**
 * Structural writes are institution_admin only. The spec's role matrix gives
 * HOD oversight of a department -- timetable, faculty, analytics -- not the
 * right to create programmes or courses, so HOD is read-only here.
 */
export function requireWriter(actor: Actor): string {
  if (actor.role !== 'institution_admin' && actor.role !== 'super_admin') {
    throw new AcademicError(403, 'forbidden', 'not permitted')
  }
  if (!actor.institutionId) {
    throw new AcademicError(400, 'no_institution', 'no institution for this session')
  }
  return actor.institutionId
}

export function requireReader(actor: Actor): string {
  if (!actor.institutionId) {
    throw new AcademicError(400, 'no_institution', 'no institution for this session')
  }
  return actor.institutionId
}

/** Postgres raises 23505 for an exclusion violation and 23505/23P01 for unique. */
export function rethrowConflict(e: unknown, code: string, message: string): never {
  const pg = (e as { cause?: { code?: string } }).cause?.code
  if (pg === '23505' || pg === '23P01' || pg === '23514') {
    throw new AcademicError(409, code, message)
  }
  throw e
}

// --- structure -------------------------------------------------------------

export async function createDepartment(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createDepartmentSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(departments)
      .values({ institutionId: tenant, ...data })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new AcademicError(409, 'code_taken', `department ${data.code} exists`)
    await auditAcademic(tx, actor, tenant, 'department.created', 'academic_departments', row.id, 'Created department', { code: row.code })
    return row
  })
}

export async function createProgram(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createProgramSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(programs)
      .values({ institutionId: tenant, ...data })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new AcademicError(409, 'code_taken', `programme ${data.code} exists`)
    await auditAcademic(tx, actor, tenant, 'programme.created', 'academic_programs', row.id, 'Created programme', {
      departmentId: row.departmentId,
      code: row.code,
      level: row.level,
      durationTerms: row.durationTerms,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'programme rejected by a constraint'))
}

/**
 * Declare a programme as an exit award of another (P3-01b, decision 2155), or clear it. Both programme
 * rows are locked in id order, so two writes cannot between them build a chain of exits.
 */
export async function setProgramExit(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = setProgramExitSchema.parse(input)
  if ((data.exitOfProgramId === null) !== (data.exitAfterTerms === null)) {
    throw new AcademicError(400, 'invalid', 'name the parent programme and the terms together, or neither')
  }
  return withTenant(tenant, async (tx) => {
    const wanted = [data.programId, ...(data.exitOfProgramId ? [data.exitOfProgramId] : [])]
    const locked = await tx.select().from(programs).where(inArray(programs.id, [...new Set(wanted)])).orderBy(asc(programs.id)).for('update')
    const row = locked.find((p) => p.id === data.programId)
    if (!row) throw new AcademicError(404, 'not_found', 'no such programme')
    if (data.exitOfProgramId) {
      const parent = locked.find((p) => p.id === data.exitOfProgramId)
      if (!parent) throw new AcademicError(404, 'not_found', 'no such programme')
      if (row.level === 'school' || row.level === 'doctoral' || parent.level === 'school') {
        throw new AcademicError(400, 'invalid', 'a school class or a doctorate cannot be an exit award')
      }
      const [child] = await tx.select({ id: programs.id }).from(programs).where(eq(programs.exitOfProgramId, data.programId)).limit(1)
      if (parent.exitOfProgramId !== null || child) {
        throw new AcademicError(409, 'exit_chain', 'An exit award cannot have exits of its own.')
      }
    }
    // Re-entry reads the parent from here, so an exit award a student has taken keeps its parent.
    if (row.exitOfProgramId !== null && row.exitOfProgramId !== data.exitOfProgramId) {
      const used = await tx.execute(sql`
        select 1 from academic_student_programs where program_id = ${data.programId}::uuid and status = 'completed' and declared_on = ended_on limit 1`)
      if (used.rows.length) throw new AcademicError(409, 'exit_in_use', 'Students have taken this exit award, so it stays an exit of the same programme.')
    }
    const [saved] = await tx
      .update(programs)
      .set({ exitOfProgramId: data.exitOfProgramId, exitAfterTerms: data.exitAfterTerms })
      .where(eq(programs.id, data.programId))
      .returning()
    await auditAcademic(tx, actor, tenant, 'programme.exit_set', 'academic_programs', data.programId, 'Set the exit award of a programme', {
      programId: data.programId,
      exitOfProgramId: data.exitOfProgramId,
      exitAfterTerms: data.exitAfterTerms,
    })
    return saved!
  }).catch((e) => rethrowConflict(e, 'invalid', 'exit award rejected by a constraint'))
}

export async function createCourse(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createCourseSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(courses)
      .values({ institutionId: tenant, ...data })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new AcademicError(409, 'code_taken', `course ${data.code} exists`)
    await auditAcademic(tx, actor, tenant, 'course.created', 'academic_courses', row.id, 'Created course', {
      departmentId: row.departmentId,
      code: row.code,
      credits: row.credits,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'course rejected by a constraint'))
}

export async function createRoom(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createRoomSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(rooms)
      .values({
        institutionId: tenant,
        code: data.code,
        building: data.building ?? null,
        capacity: data.capacity ?? null,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new AcademicError(409, 'code_taken', `room ${data.code} exists`)
    await auditAcademic(tx, actor, tenant, 'room.created', 'academic_rooms', row.id, 'Created room', { code: row.code, capacity: row.capacity })
    return row
  })
}

// --- terms -----------------------------------------------------------------

export async function createTerm(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createTermSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(terms)
      .values({ institutionId: tenant, ...data })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new AcademicError(409, 'code_taken', `term ${data.code} exists`)
    await auditAcademic(tx, actor, tenant, 'term.created', 'academic_terms', row.id, 'Created term', {
      code: row.code,
      startsOn: row.startsOn,
      endsOn: row.endsOn,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'term rejected by a constraint'))
}

const VOCABULARY_READERS: readonly Role[] = [...STAFF, 'student']

/**
 * The institution's terms as the desktop's year selector reads them (P2-23,
 * W5), newest first. The module keeps no separate academic year, so a term is
 * the closest thing there is. Who may ask is the route's role table.
 */
export async function listYears(actor: Actor) {
  if (![...ADMIN, ...TEACHING, 'student'].includes(actor.role)) throw new AcademicError(403, 'forbidden', 'not permitted')
  if (!actor.institutionId) throw new AcademicError(400, 'no_institution', 'no institution for this session')
  const rows = await withTenant(actor.institutionId, (tx) =>
    tx.select({ id: terms.id, code: terms.code, label: terms.name, current: terms.isCurrent }).from(terms).orderBy(desc(terms.startsOn), desc(terms.code)),
  )
  return rows
}

/**
 * The vocabulary the assistant host reads to turn "autumn" into a term code
 * (P2-25a2-pre, decision 1620): code, label and current, nothing else. Every
 * role the assistant serves may read it, because it names no person and no
 * amount; the row level policy still scopes it to the institution.
 */
export async function listTermCodes(actor: Actor) {
  if (!VOCABULARY_READERS.includes(actor.role)) throw new AcademicError(403, 'forbidden', 'not permitted')
  if (!actor.institutionId) throw new AcademicError(400, 'no_institution', 'no institution for this session')
  return withTenant(actor.institutionId, (tx) =>
    tx.select({ code: terms.code, label: terms.name, current: terms.isCurrent }).from(terms).orderBy(desc(terms.startsOn), desc(terms.code)),
  )
}

/**
 * Clears the previous current term in the same transaction as setting the new
 * one. The partial unique index makes two current terms impossible, so doing
 * these separately would fail rather than silently produce a second one.
 */
export async function setCurrentTerm(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const { termId } = setCurrentTermSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [previous] = await tx
      .update(terms)
      .set({ isCurrent: false })
      .where(eq(terms.isCurrent, true))
      .returning({ id: terms.id })
    const [row] = await tx
      .update(terms)
      .set({ isCurrent: true })
      .where(eq(terms.id, termId))
      .returning({ id: terms.id })
    if (!row) throw new AcademicError(404, 'no_such_term', 'no such term')
    // Reselecting the term that was already current changes nothing.
    if (previous?.id !== row.id) {
      await auditAcademic(tx, actor, tenant, 'term.current_set', 'academic_terms', row.id, 'Set current term', {
        previousTermId: previous?.id ?? null,
        currentTermId: row.id,
      })
    }
  })
}

/**
 * The registration and drop dates, set once the committee has met. Kept apart
 * from createTerm because a term is usually created before its calendar is
 * agreed, and because this is the field enrollment and refunds read.
 */
export async function setTermCalendar(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const { termId, ...dates } = setTermCalendarSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .update(terms)
      .set({
        registrationOpensOn: dates.registrationOpensOn ?? null,
        registrationClosesOn: dates.registrationClosesOn ?? null,
        addDropEndsOn: dates.addDropEndsOn ?? null,
        withdrawEndsOn: dates.withdrawEndsOn ?? null,
      })
      .where(eq(terms.id, termId))
      .returning()
    if (!row) throw new AcademicError(404, 'no_such_term', 'no such term')
    await auditAcademic(tx, actor, tenant, 'term.calendar_set', 'academic_terms', row.id, 'Set term registration calendar', {
      registrationOpensOn: row.registrationOpensOn,
      registrationClosesOn: row.registrationClosesOn,
      addDropEndsOn: row.addDropEndsOn,
      withdrawEndsOn: row.withdrawEndsOn,
    })
    return row
  }).catch((e) =>
    rethrowConflict(
      e,
      'invalid',
      'those dates fall outside the term, or run backwards',
    ),
  )
}

// --- cohorts ---------------------------------------------------------------

export async function createSection(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createSectionSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(sections)
      .values({ institutionId: tenant, ...data })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new AcademicError(409, 'exists', 'that cohort already exists')
    await auditAcademic(tx, actor, tenant, 'section.created', 'academic_sections', row.id, 'Created section', {
      programId: row.programId,
      admissionYear: row.admissionYear,
      label: row.label,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'cohort rejected by a constraint'))
}

/** A member of this institution with one of these roles, by email. */
async function staffByEmail(tx: Parameters<Parameters<typeof withTenant>[1]>[0], tenant: string, email: string, roles: readonly Role[]) {
  const [person] = await tx
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(and(eq(users.institutionId, tenant), sql`lower(${users.email}) = ${email.toLowerCase()}`))
  if (!person) throw new AcademicError(404, 'no_such_user', `nobody here has the email ${email}`)
  if (!roles.includes(person.role)) throw new AcademicError(400, 'wrong_role', `${email} is ${person.role.replace('_', ' ')}, not ${roles.join(' or ').replace('_', ' ')}`)
  return person.id
}

/**
 * The head of a department: the HoD whose student-level view covers its
 * programmes' students (decision 194). Until one is set, no HoD sees them.
 */
export async function setDepartmentHead(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = setDepartmentHeadSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const head = data.email ? await staffByEmail(tx, tenant, data.email, ['hod']) : null
    const [row] = await tx.update(departments).set({ hodUserId: head }).where(eq(departments.id, data.departmentId)).returning()
    if (!row) throw new AcademicError(404, 'no_such_department', 'no such department')
    await auditAcademic(tx, actor, tenant, 'department.head_set', 'academic_departments', row.id, 'Set department head', { hodUserId: row.hodUserId })
    return row
  })
}

/** A section's class teacher (K-12): their students' contact details and records. */
export async function setClassTeacher(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = setClassTeacherSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const teacher = data.email ? await staffByEmail(tx, tenant, data.email, ['faculty', 'hod']) : null
    const [row] = await tx.update(sections).set({ classTeacherId: teacher }).where(eq(sections.id, data.sectionId)).returning()
    if (!row) throw new AcademicError(404, 'no_such_section', 'no such section')
    await auditAcademic(tx, actor, tenant, 'section.teacher_set', 'academic_sections', row.id, 'Set class teacher', { classTeacherId: row.classTeacherId })
    return row
  })
}

export async function addSectionMember(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = addSectionMemberSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    // The user must be visible inside this tenant. RLS on users makes another
    // institution's student non-existent here, so this cannot enrol across
    // tenants even if an id from elsewhere is supplied.
    const [target] = await tx
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, data.userId))
    if (!target) throw new AcademicError(404, 'no_such_user', 'no such user')
    if (target.role !== 'student') {
      throw new AcademicError(400, 'not_a_student', 'only students join a cohort')
    }

    // The section must be this institution's too: the membership's foreign key
    // names the section by id alone (NEW-126), so the ordinary entry point checks.
    const [section] = await tx.select({ id: sections.id }).from(sections).where(eq(sections.id, data.sectionId))
    if (!section) throw new AcademicError(404, 'no_such_section', 'no such section')

    const [added] = await tx
      .insert(sectionMembers)
      .values({ institutionId: tenant, sectionId: data.sectionId, userId: data.userId })
      .onConflictDoNothing({ target: [sectionMembers.sectionId, sectionMembers.userId] })
      .returning({ userId: sectionMembers.userId })
    if (added) {
      await auditAcademic(tx, actor, tenant, 'section.member_added', 'academic_sections', data.sectionId, 'Added student to section', {
        studentId: added.userId,
      })
    }
  }).catch((e) => {
    // Only the school roster rules are translated; the constraints are created in migration 0013.
    const constraint = ((e as { cause?: unknown }).cause ?? e) as { constraint?: string }
    if (constraint.constraint === 'academic_school_member_one_section') {
      throw new AcademicError(409, 'school_section_taken', 'The student already has a section for this class and school year.')
    }
    if (constraint.constraint === 'academic_school_section_finalised') {
      throw new AcademicError(409, 'school_section_finalised', 'This section has already been promoted.')
    }
    throw e
  })
}

// --- offerings and slots ---------------------------------------------------

export async function createOffering(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createOfferingSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(offerings)
      .values({
        institutionId: tenant,
        termId: data.termId,
        courseId: data.courseId,
        sectionId: data.sectionId,
        facultyUserId: data.facultyUserId ?? null,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) {
      throw new AcademicError(409, 'exists', 'that course is already offered to that cohort')
    }
    await auditAcademic(tx, actor, tenant, 'offering.created', 'academic_offerings', row.id, 'Created offering', {
      termId: row.termId,
      courseId: row.courseId,
      sectionId: row.sectionId,
      facultyUserId: row.facultyUserId,
    })
    return row
  }).catch((e) => rethrowConflict(e, 'invalid', 'offering rejected by a constraint'))
}

export async function createSlot(actor: Actor, input: unknown) {
  const tenant = requireWriter(actor)
  const data = createSlotSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(slots)
      .values({ institutionId: tenant, ...data })
      .returning()
    await auditAcademic(tx, actor, tenant, 'slot.created', 'academic_slots', row!.id, 'Created timetable slot', {
      offeringId: row!.offeringId,
      roomId: row!.roomId,
      dayOfWeek: row!.dayOfWeek,
      startsAt: row!.startsAt,
      endsAt: row!.endsAt,
    })
    return row!
  }).catch((e) =>
    // The exclusion constraints named here are created in migration 0001.
    rethrowConflict(
      e,
      'clash',
      'that room or that lecturer is already booked in an overlapping slot',
    ),
  )
}

// --- reads -----------------------------------------------------------------

export async function listStructure(actor: Actor) {
  const tenant = requireReader(actor)
  return withTenant(tenant, async (tx) => ({
    departments: await tx.select().from(departments).orderBy(departments.code),
    programs: await tx.select().from(programs).orderBy(programs.code),
    courses: await tx.select().from(courses).orderBy(courses.code),
    rooms: await tx.select().from(rooms).orderBy(rooms.code),
    terms: await tx.select().from(terms).orderBy(terms.startsOn),
  }))
}

export async function listSections(actor: Actor) {
  const tenant = requireReader(actor)
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: sections.id,
        label: sections.label,
        admissionYear: sections.admissionYear,
        programCode: programs.code,
        programName: programs.name,
        members: sql<number>`count(${sectionMembers.userId})`.mapWith(Number),
      })
      .from(sections)
      .innerJoin(programs, eq(programs.id, sections.programId))
      .leftJoin(sectionMembers, eq(sectionMembers.sectionId, sections.id))
      .groupBy(sections.id, programs.code, programs.name)
      .orderBy(programs.code, sections.admissionYear, sections.label),
  )
}

export async function listOfferings(actor: Actor) {
  const tenant = requireReader(actor)
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: offerings.id,
        courseCode: courses.code,
        courseTitle: courses.title,
        sectionLabel: sections.label,
        programCode: programs.code,
        termCode: terms.code,
        facultyName: users.name,
      })
      .from(offerings)
      .innerJoin(courses, eq(courses.id, offerings.courseId))
      .innerJoin(sections, eq(sections.id, offerings.sectionId))
      .innerJoin(programs, eq(programs.id, sections.programId))
      .innerJoin(terms, eq(terms.id, offerings.termId))
      .leftJoin(users, eq(users.id, offerings.facultyUserId))
      .orderBy(terms.code, courses.code),
  )
}

/**
 * The weekly timetable, scoped by who is asking:
 *
 * - a student sees the slots of every cohort they belong to, electives included
 * - a lecturer sees what they teach
 * - an admin or HOD sees the whole institution
 *
 * Always the current term. Returns an empty timetable rather than an error when
 * no term is marked current, because "the registrar has not opened the semester
 * yet" is an ordinary state, not a fault.
 */
export async function getTimetable(actor: Actor): Promise<Timetable> {
  const tenant = requireReader(actor)

  return withTenant(tenant, async (tx): Promise<Timetable> => {
    const [term] = await tx
      .select({ id: terms.id, code: terms.code })
      .from(terms)
      .where(eq(terms.isCurrent, true))
      .limit(1)
    if (!term) return { termCode: null, entries: [] }

    const scope =
      actor.role === 'student'
        ? inArray(
            offerings.sectionId,
            tx
              .select({ id: sectionMembers.sectionId })
              .from(sectionMembers)
              .where(eq(sectionMembers.userId, actor.id)),
          )
        : actor.role === 'faculty'
          ? eq(offerings.facultyUserId, actor.id)
          : undefined

    const entries = await tx
      .select({
        slotId: slots.id,
        dayOfWeek: slots.dayOfWeek,
        startsAt: slots.startsAt,
        endsAt: slots.endsAt,
        courseCode: courses.code,
        courseTitle: courses.title,
        sectionLabel: sections.label,
        programCode: programs.code,
        roomCode: rooms.code,
        facultyName: users.name,
      })
      .from(slots)
      .innerJoin(offerings, eq(offerings.id, slots.offeringId))
      .innerJoin(courses, eq(courses.id, offerings.courseId))
      .innerJoin(sections, eq(sections.id, offerings.sectionId))
      .innerJoin(programs, eq(programs.id, sections.programId))
      .innerJoin(rooms, eq(rooms.id, slots.roomId))
      .leftJoin(users, eq(users.id, offerings.facultyUserId))
      .where(and(eq(offerings.termId, term.id), scope))
      .orderBy(slots.dayOfWeek, slots.startsAt)

    return { termCode: term.code, entries }
  })
}
