import { and, asc, desc, eq } from 'drizzle-orm'
import { db, institutionModules, withTenant } from '@campusos/db'
import { ADMIN, MEMBERS, OFFICE, TEACHING, canAccessStudent, type Role, type StudentPurpose } from '@campusos/module-framework'
import { programs, sectionMembers, sections, studentPrograms } from '../schema'
import { requireReader, type Actor } from './operations'
import { studentProfile } from './profiles'

/**
 * The header and tabs of a student's record. Identity is this module's own.
 * Every other area is a link to that module's page for the student, because the
 * modules that hold fees, marks or attendance depend on this one and cannot be
 * imported here without a cycle -- so there are no figures from them.
 *
 * A link is offered only when the module is enabled, the viewer's role is one
 * the destination page lists, and the student is theirs to see for the page's
 * purpose. `roles` and `purpose` copy the destination page and operation;
 * scripts/student-360-links.test.ts fails when a page drifts from them.
 */
export interface StudentArea {
  label: string
  moduleId: string
  path: string
  roles: readonly Role[]
  /** Null where the page checks the student itself and has no purpose of its own (hostel). */
  purpose: StudentPurpose | null
}

export const STUDENT_AREAS: readonly StudentArea[] = [
  { label: 'Marks', moduleId: 'examinations', path: '/m/examinations/performance', roles: [...TEACHING, 'student'], purpose: 'academic_record' },
  { label: 'Fees', moduleId: 'fees', path: '/m/fees/student', roles: [...OFFICE, 'hod'], purpose: 'fee_ledger' },
  { label: 'Mentoring', moduleId: 'mentoring', path: '/m/mentoring/mentee', roles: TEACHING, purpose: 'mentoring' },
  { label: 'Skills', moduleId: 'skills', path: '/m/skills/student', roles: TEACHING, purpose: 'skills' },
  { label: 'Documents', moduleId: 'documents', path: '/m/documents', roles: MEMBERS, purpose: 'academic_record' },
  { label: 'Hostel', moduleId: 'hostel', path: '/m/hostel/resident', roles: [...ADMIN, 'hostel_staff'], purpose: null },
]

export interface StudentOverview {
  header: {
    name: string
    rollNo: string | null
    registrationNo: string | null
    /** The lead programme, `CODE - Name`; null when none is declared or the viewer may not read the academic record. */
    programme: string | null
    status: string | null
    classes: string[]
  }
  links: { label: string; href: string }[]
}

export async function studentOverview(actor: Actor, studentId: string): Promise<StudentOverview> {
  const tenant = requireReader(actor)
  // Refuses (403 not_your_student, or 404 for another tenant's id) before anything is read.
  const profile = await studentProfile(actor, studentId)
  const enabled = new Set(
    (await db.select({ id: institutionModules.moduleId }).from(institutionModules).where(and(eq(institutionModules.institutionId, tenant), eq(institutionModules.enabled, true)))).map((r) => r.id),
  )
  return withTenant(tenant, async (tx) => {
    const record = await canAccessStudent(tx, actor, studentId, 'academic_record')
    let programme: string | null = null
    let status: string | null = null
    let classes: string[] = []
    if (record) {
      const [lead] = await tx
        .select({ code: programs.code, name: programs.name, status: studentPrograms.status })
        .from(studentPrograms)
        .innerJoin(programs, eq(programs.id, studentPrograms.programId))
        .where(eq(studentPrograms.studentId, studentId))
        .orderBy(desc(studentPrograms.isPrimary), asc(studentPrograms.status), desc(studentPrograms.declaredOn))
        .limit(1)
      if (lead) {
        programme = `${lead.code} - ${lead.name}`
        status = lead.status
      }
      const rows = await tx
        .select({ code: programs.code, label: sections.label, year: sections.admissionYear })
        .from(sectionMembers)
        .innerJoin(sections, eq(sections.id, sectionMembers.sectionId))
        .innerJoin(programs, eq(programs.id, sections.programId))
        .where(eq(sectionMembers.userId, studentId))
        .orderBy(desc(sections.admissionYear), asc(programs.code), asc(sections.label))
      classes = rows.map((r) => `${r.code} ${r.label} ${r.year}`)
    }
    const links: StudentOverview['links'] = []
    for (const a of STUDENT_AREAS) {
      if (!enabled.has(a.moduleId) || !a.roles.includes(actor.role as Role)) continue
      if (a.purpose && !(await canAccessStudent(tx, actor, studentId, a.purpose))) continue
      links.push({ label: a.label, href: `${a.path}?studentId=${encodeURIComponent(studentId)}` })
    }
    return {
      header: { name: profile.name, rollNo: profile.rollNo, registrationNo: profile.registrationNo, programme, status, classes },
      links,
    }
  })
}
