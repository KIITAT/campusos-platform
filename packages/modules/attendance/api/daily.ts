import { eq, sql } from 'drizzle-orm'
import * as z from 'zod'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { sectionRosterOn } from '@campusos/module-academic/api'
import { notify } from '@campusos/module-notices/api'
import { attendanceIdempotencyKeys, dailySubmissions } from '../schema'
import { AttendanceError, rulesOf, type Actor } from './operations'

/**
 * A section's register, once a day, kept by its class teacher (P1-13a): the
 * school's roll call beside period attendance. The old form is one submission
 * for the whole section -- everyone not ticked absent is present. The grid
 * (KAN-22) names a state per student: present, absent, late or on leave. Saving
 * again corrects it. Absentees and their guardians are told once.
 */

const MODULE = 'attendance'
/** How far back a register may be marked or corrected, in days (D9). */
export const DAILY_BACKDATE_DAYS = 7

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

const tenantOf = (actor: Actor) => {
  if (!actor.institutionId) throw new AttendanceError(400, 'no_institution', 'no institution for this session')
  return actor.institutionId
}
const isAdmin = (r: Actor['role']) => r === 'institution_admin' || r === 'super_admin'
const mayKeep = (r: Actor['role']) => isAdmin(r) || r === 'faculty' || r === 'hod'
// One array literal, not one parameter per element (as notices/api/operations.ts).
const literal = (ids: string[]) => `{${ids.join(',')}}`

/** Late counts as present; on leave is a label only: it grants no excuse (only an office excuse does). */
export const DAY_STATES = ['present', 'absent', 'late', 'leave'] as const
type State = (typeof DAY_STATES)[number]
const isPresent = (s: State) => s === 'present' || s === 'late'
const state = z.enum(['', ...DAY_STATES])
/** The host leaves a blank cell out of a posted row, so a state not marked yet is spelled `none` in the loaded column and a blank select reads as ''. */
const loaded = z.enum(['', 'none', ...DAY_STATES]).transform((v) => (v === 'none' ? '' : v))

/** One row of the grid. A blank state is "not marked yet": only allowed where the row was blank when loaded. */
const gridRow = z
  .object({
    studentId: z.string().min(1),
    status: state.default(''),
    /** What the grid showed when it was loaded; posted by the browser form, so a save can tell what this tab changed. */
    wasStatus: loaded.optional(),
  })
  .refine((r) => r.status !== '' || r.wasStatus === '', { path: ['status'], message: 'choose a state for this student' })

export const markDaySchema = z
  .object({
    sectionId: z.uuid(),
    onDate: z.iso.date(),
    /** The students absent; everyone else in the section is present. The old shape, kept as it was. */
    absent: z.preprocess(
      (v) => (v === undefined || v === null || v === '' ? [] : Array.isArray(v) ? v : [v]),
      z.array(z.string().min(1)).max(500),
    ),
    /** The grid: a state per student named. Students not named are left as they are. */
    marks: z.array(gridRow).min(1).max(500).optional(),
    /** When it was saved on the device, for a register sent later. */
    capturedAt: z.iso.datetime().optional(),
  })
  .refine((d) => !d.marks || d.absent.length === 0, { path: ['marks'], message: 'send marks or absent, not both' })
  // A save that arrives late, with nothing to compare, would overwrite whatever was marked in between (NEW-2568).
  .refine((d) => !d.capturedAt || (d.marks !== undefined && d.marks.every((m) => m.wasStatus !== undefined)), { path: ['marks'], message: 'a register sent later says what each mark was when it was loaded: reload the register and mark it again' })
  .refine((d) => !d.marks || new Set(d.marks.map((m) => m.studentId)).size === d.marks.length, { path: ['marks'], message: 'a student is listed twice' })
  .meta({ id: 'AttendanceMarkDay' })

const sheetQuery = z.object({ sectionId: z.uuid().nullable().optional(), onDate: z.iso.date().nullable().optional() })

interface Section { id: string; class_teacher_id: string | null; name: string }
interface Pupil { id: string; name: string; roll_no: string | null }
/** A mark saved in this register for a pupil who is no longer on its roster that day. */
interface Kept { value: string; label: string; present: boolean; status: State }

/** A stored mark's state: its status, or for a mark that predates it, its present flag. */
const stateOf = (r: { present: boolean; status: string | null }): State => (r.status as State | null) ?? (r.present ? 'present' : 'absent')

/** `lock` holds the section row against a promotion for the save that follows; a read needs none. */
async function sectionFor(tx: Tx, actor: Actor, sectionId: string, lock = false): Promise<Section> {
  const [s] = (await tx.execute(sql`
    select s.id, s.class_teacher_id, p.code || '-' || s.label as name
      from academic_sections s join academic_programs p on p.id = s.program_id
     where s.id = ${sectionId} ${lock ? sql`for share of s` : sql``}`)).rows as unknown as Section[]
  if (!s) throw new AttendanceError(404, 'no_such_section', 'no such section')
  if (!isAdmin(actor.role) && s.class_teacher_id !== actor.id) {
    throw new AttendanceError(403, 'not_class_teacher', 'only the section’s class teacher marks its daily attendance')
  }
  return s
}

async function today(tx: Tx, tenant: string): Promise<string> {
  const { timeZone } = await rulesOf(tx, tenant)
  const [r] = (await tx.execute(sql`select ((now() at time zone ${timeZone})::date)::text as d`)).rows as { d: string }[]
  return r!.d
}

/** Promotion records the incoming term start and both destinations in its audit event.
 * The destination membership and source promotion carry the same transaction timestamp.
 * A mark saved before a late promotion stays with the register that took it. */
export async function pupilsOf(tx: Tx, sectionId: string, onDate: string): Promise<Pupil[]> {
  return (await tx.execute(sql`
    select u.id, coalesce(u.name, u.email) as name, p.roll_no
      from academic_section_members m
      join users u on u.id = m.user_id and u.role = 'student' and u.erased_at is null
      left join academic_student_profiles p on p.student_id = u.id
     where m.section_id = ${sectionId}
       and ${sectionRosterOn(sql`m.section_id`, sql`${onDate}`)}
       and not exists (
         select 1 from audit_log e where e.entity = 'academic_sections' and e.action = 'school.section_promoted'
           and e.entity_id = ${sectionId}::text and (e.detail->>'startedOn')::date <= ${onDate}::date)
       and not exists (
         select 1 from academic_section_members old_member
           -- The id is turned into text behind "offset 0": under row security, Postgres 18.7 no
           -- longer put a cast of another table's column into the index condition, and read every section event (NEW-1650).
           join (select s.id, s.id::text as id_text, s.school_promoted_at from academic_sections s offset 0) src
             on src.id = old_member.section_id and src.school_promoted_at = m.created_at
           -- offset 0 keeps the entity_id lookup an index condition per source section, not a filter over every tenant's events
           cross join lateral (select e0.detail from audit_log e0 where e0.entity = 'academic_sections'
             and e0.entity_id = src.id_text and e0.action = 'school.section_promoted' offset 0) e
          where old_member.user_id = m.user_id
            and m.section_id::text in (e.detail->>'promotedSectionId', e.detail->>'detainedSectionId')
            and ((e.detail->>'startedOn')::date > ${onDate}::date or exists (
              select 1 from attendance_daily_marks old_mark where old_mark.section_id = src.id
                and old_mark.student_id = m.user_id and old_mark.on_date = ${onDate}::date)))
     order by p.roll_no nulls last, name, u.id`)).rows as unknown as Pupil[]
}

async function markDayWithin(tx: Tx, tenant: string, actor: Actor, d: z.output<typeof markDaySchema>) {
  const absent = new Set(d.absent)
  const section = await sectionFor(tx, actor, d.sectionId, true)
  const now = await today(tx, tenant)
  const [ok] = (await tx.execute(sql`
    select ${d.onDate}::date between ${now}::date - ${DAILY_BACKDATE_DAYS}::int and ${now}::date as ok`)).rows as { ok: boolean }[]
  if (!ok!.ok) throw new AttendanceError(400, 'day_out_of_range', `attendance is marked for today or the ${DAILY_BACKDATE_DAYS} days before it`)
  // Two saves of one register serialise here, so an absentee is told once.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`attendance.daily:${d.sectionId}:${d.onDate}`}, 0))`)
  const pupils = await pupilsOf(tx, d.sectionId, d.onDate)
  if (pupils.length === 0) throw new AttendanceError(409, 'empty_section', 'the section has no students')
  const ids = new Set(pupils.map((p) => p.id))
  if ([...absent, ...(d.marks ?? []).map((m) => m.studentId)].some((id) => !ids.has(id))) throw new AttendanceError(400, 'not_in_section', 'one of those students is not in this section')
  const before = new Map(
    ((await tx.execute(sql`
      select student_id, present, status from attendance_daily_marks
       where section_id = ${d.sectionId} and on_date = ${d.onDate}::date`)).rows as { student_id: string; present: boolean; status: string | null }[]).map((r) => [r.student_id, stateOf(r)]),
  )
  // The state each written student ends in. The old list says only absent or not: a late or on-leave mark that still fits it stays.
  const target = new Map<string, State>()
  if (d.marks) {
    for (const m of d.marks) {
      if (m.status === '' || m.status === m.wasStatus) continue // left as loaded, so a stale tab cannot undo another's mark
      if (before.get(m.studentId) === m.status) continue // already as wanted, whoever saved it
      if (m.wasStatus !== undefined && (before.get(m.studentId) ?? '') !== m.wasStatus) {
        throw new AttendanceError(409, 'stale_register', 'a mark on this register changed since you opened it: reload the register and mark it again')
      }
      target.set(m.studentId, m.status)
    }
  } else {
    for (const p of pupils) {
      const was = before.get(p.id)
      target.set(p.id, absent.has(p.id) ? (was === 'leave' ? 'leave' : 'absent') : was === 'late' ? 'late' : 'present')
    }
  }
  const corrected = [...target].filter(([id, st]) => before.has(id) && before.get(id) !== st).length
  if (target.size) {
    await tx.execute(sql`
      insert into attendance_daily_marks (institution_id, section_id, on_date, student_id, present, status, marked_by)
      select ${tenant}::uuid, ${d.sectionId}::uuid, ${d.onDate}::date, x.id, x.status in ('present', 'late'), x.status, ${actor.id}
        from unnest(${literal([...target.keys()])}::text[], ${literal([...target.values()])}::text[]) as x(id, status)
      on conflict (section_id, on_date, student_id) do update
         set present = excluded.present, status = excluded.status, marked_by = excluded.marked_by, marked_at = now()
       where coalesce(attendance_daily_marks.status, case when attendance_daily_marks.present then 'present' else 'absent' end) is distinct from excluded.status`)
  }

  const newlyAbsent = pupils.filter((p) => target.get(p.id) === 'absent' && before.get(p.id) !== 'absent')
  if (newlyAbsent.length) {
    const excused = new Set(
      ((await tx.execute(sql`
        select distinct student_id from attendance_excuses
         where student_id = any(${literal(newlyAbsent.map((p) => p.id))}::text[])
           and revoked_at is null and offering_id is null
           and ${d.onDate}::date between from_on and to_on`)).rows as { student_id: string }[]).map((r) => r.student_id),
    )
    const when = new Date(`${d.onDate}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', dateStyle: 'medium' })
    // ponytail: one notify per absentee, as tellAbsentees; batch if a section passes a few hundred.
    for (const p of newlyAbsent) {
      if (excused.has(p.id)) continue
      await notify(tx, tenant, {
        userIds: [p.id],
        moduleId: MODULE,
        title: `Absent on ${when}`,
        body: `${p.name} was marked absent in ${section.name} on ${when}.`,
        link: '/m/attendance/me',
        alsoGuardians: { link: '/m/parents' },
      })
    }
  }
  const final = (id: string): State | '' => target.get(id) ?? before.get(id) ?? ''
  const inState = (s: State) => pupils.filter((p) => final(p.id) === s).map((p) => p.id)
  const tally = { absent: inState('absent'), late: inState('late'), leave: inState('leave') }
  await audit(tx, {
    institutionId: tenant,
    actorId: actor.id,
    actorEmail: actor.email ?? null,
    moduleId: MODULE,
    action: 'attendance.daily_marked',
    entity: 'attendance_daily_marks',
    entityId: `${d.sectionId}:${d.onDate}`,
    reason: `${tally.absent.length} absent of ${pupils.length}; ${corrected} corrected`,
    detail: { sectionId: d.sectionId, onDate: d.onDate, absent: tally.absent, late: tally.late, leave: tally.leave, corrected },
  })
  const n = { present: pupils.filter((p) => { const f = final(p.id); return f !== '' && isPresent(f) }).length, absent: tally.absent.length, late: tally.late.length, leave: tally.leave.length, unmarked: pupils.filter((p) => !final(p.id)).length }
  const extra = [n.late && `${n.late} of them late`, n.leave && `${n.leave} on leave`, n.unmarked && `${n.unmarked} not marked`].filter(Boolean)
  return {
    sectionId: d.sectionId,
    onDate: d.onDate,
    ...n,
    corrected,
    notice: `Saved: ${n.present} present, ${n.absent} absent${extra.length ? `, ${extra.join(', ')}` : ''}.`,
  }
}

/** Mark a section's day: from the old list, everyone not listed absent is present (D10 to D12); from the grid, the students it names. */
export async function markDay(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!mayKeep(actor.role)) throw new AttendanceError(403, 'forbidden', 'not permitted')
  const d = markDaySchema.parse(input)
  return withTenant(tenant, async (tx) => {
    // The claim is the first statement: a second delivery waits here, before the section or the marks are read.
    const { value, replayed } = await withIdempotencyKey<{ id: string; result: Awaited<ReturnType<typeof markDayWithin>> }>(
      tx,
      attendanceIdempotencyKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'daily', key: actor.idempotencyKey, request: d },
      async () => {
        const result = await markDayWithin(tx, tenant, actor, d)
        if (!actor.idempotencyKey) return { id: '', result }
        const [row] = await tx
          .insert(dailySubmissions)
          .values({ institutionId: tenant, sectionId: d.sectionId, onDate: d.onDate, markedBy: actor.id, capturedAt: d.capturedAt ? new Date(d.capturedAt) : null, result })
          .returning({ id: dailySubmissions.id })
        return { id: row!.id, result }
      },
      async (id) => {
        const [row] = await tx.select({ id: dailySubmissions.id, result: dailySubmissions.result }).from(dailySubmissions).where(eq(dailySubmissions.id, id))
        return row && { id: row.id, result: row.result as Awaited<ReturnType<typeof markDayWithin>> }
      },
    )
    return { ...value.result, ...(value.id && { submissionId: value.id }), ...(replayed && { replayed: true }) }
  })
}

/** The register for one section and day, and the sections the reader keeps (D13). */
export async function dailySheet(actor: Actor, sectionId?: string | null, onDate?: string | null) {
  const tenant = tenantOf(actor)
  if (!mayKeep(actor.role)) throw new AttendanceError(403, 'forbidden', 'not permitted')
  const q = sheetQuery.parse({ sectionId: sectionId || null, onDate: onDate || null })
  return withTenant(tenant, async (tx) => {
    const now = await today(tx, tenant)
    const sections = ((await tx.execute(sql`
      select s.id as value, p.code || '-' || s.label || ' (' || s.admission_year || ')' as label
        from academic_sections s join academic_programs p on p.id = s.program_id
       where ${isAdmin(actor.role)} or s.class_teacher_id = ${actor.id}
       order by s.admission_year desc, p.code, s.label`)).rows as { value: string; label: string }[])
    if (q.sectionId && !sections.some((s) => s.value === q.sectionId)) await sectionFor(tx, actor, q.sectionId)
    const id = q.sectionId ?? sections[0]?.value ?? null
    const day = q.onDate ?? now
    if (!id) return { sections, sectionId: null, onDate: day, today: now, students: [], kept: [] as Kept[], absent: [] as string[], statuses: {} as Record<string, State | ''>, marked: false }
    const pupils = await pupilsOf(tx, id, day)
    const marks = (await tx.execute(sql`
      select student_id, present, status from attendance_daily_marks where section_id = ${id} and on_date = ${day}::date`)).rows as { student_id: string; present: boolean; status: string | null }[]
    // A mark kept across a late promotion belongs to this register but not to its roster: show it, read only.
    const onRoster = new Set(pupils.map((p) => p.id))
    const orphans = marks.filter((m) => !onRoster.has(m.student_id))
    const names = orphans.length
      ? ((await tx.execute(sql`select id, coalesce(name, email) as name from users where id = any(${literal(orphans.map((m) => m.student_id))}::text[])`)).rows as { id: string; name: string }[])
      : []
    const kept: Kept[] = orphans
      .map((m) => ({ value: m.student_id, label: names.find((n) => n.id === m.student_id)?.name ?? m.student_id, present: m.present, status: stateOf(m) }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value))
    return {
      sections,
      sectionId: id,
      onDate: day,
      today: now,
      students: pupils.map((p) => ({ value: p.id, label: p.roll_no ? `${p.name} (${p.roll_no})` : p.name })),
      kept,
      absent: marks.filter((m) => !m.present && onRoster.has(m.student_id)).map((m) => m.student_id),
      /** Each student's state on the day; blank is not marked yet. */
      statuses: Object.fromEntries(pupils.map((p) => [p.id, marks.find((m) => m.student_id === p.id) ? stateOf(marks.find((m) => m.student_id === p.id)!) : ''])) as Record<string, State | ''>,
      marked: marks.length > 0,
    }
  })
}
