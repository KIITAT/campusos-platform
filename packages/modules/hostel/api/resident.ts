import { sql } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import { logSensitiveRead } from '@campusos/db/sensitive-reads'
import { localParts, nightOf, zoneIn } from './clock'
import { HostelError, requireWarden, type Actor, type Tx } from './operations'
import { loadPolicy } from './policy'
import { loadFacts } from './presence'
import { derivePresence } from './presence-rules'
import { categoryMap, refOf } from './tickets'
import { at } from './ticket-access'
import { assertStudentInScope, scopeOf } from './scope'
import { recordDisciplineSchema, residentQuerySchema, withdrawDisciplineSchema, type DisciplineRow, type ResidentView } from './schemas'

const MODULE = 'hostel'

/** Late-coming history looks back this far; active points count this many days (D1356). */
const CASE_DAYS = 90
const POINT_DAYS = 365

/**
 * Whether the actor may record discipline against a resident (D1358): administrators, a chief, or a warden with
 * block-level scope over the resident's block. A floor warden may not. Called after the scope guard.
 */
async function mayRecord(tx: Tx, tenant: string, actor: Actor, studentId: string): Promise<boolean> {
  // An unscoped warden is "unrestricted" for reading only (D1350); writing a record is for the chief or a block row (NEW-340).
  const s = await scopeOf(tx, tenant, actor)
  if (s.chief) return true
  const [home] = (await tx.execute(sql`
    select r.block_id from hostel_allocations a join hostel_rooms r on r.id = a.room_id
     where a.student_id = ${studentId} and a.vacated_on is null limit 1`)).rows as { block_id: string }[]
  return !!home && s.blocks.has(home.block_id)
}

const row = (r: Record<string, unknown>): DisciplineRow => ({
  id: r.id as string,
  points: Number(r.points),
  action: r.action as string,
  reason: r.reason as string,
  createdAt: new Date(r.createdAt as string).toISOString(),
  withdrawnAt: r.withdrawnAt ? new Date(r.withdrawnAt as string).toISOString() : null,
  withdrawReason: (r.withdrawReason as string | null) ?? null,
})

/**
 * One resident for a warden (P2-22b, D1356): where they sleep, what the hostel believes, late-coming and
 * disciplinary history, leave, the emergency contact. Opening it is a sensitive read, written in the same
 * transaction; a refused view (out of scope) writes none.
 */
export async function residentView(actor: Actor, input: unknown, now = new Date()): Promise<ResidentView> {
  const tenant = requireWarden(actor)
  const { studentId } = residentQuerySchema.parse(input)
  return withTenant(tenant, async (tx) => {
    await assertStudentInScope(tx, tenant, actor, studentId)
    const [who] = (await tx.execute(sql`select id, name from users where id = ${studentId} and role = 'student'`)).rows as { id: string; name: string | null }[]
    if (!who) throw new HostelError(404, 'no_such_resident', 'no such resident')
    await logSensitiveRead(tx, {
      institutionId: tenant,
      readerId: actor.id,
      subjectId: studentId,
      moduleId: MODULE,
      kind: 'hostel.student_record',
      entity: 'hostel_residents',
      entityId: studentId,
      purpose: 'warden follow-up',
    })

    const zone = await zoneIn(tx, tenant)
    const night = await nightOf(tx, now, zone)
    const { day, time } = await localParts(tx, now, zone)
    const p = await loadPolicy(tx, tenant)
    const [home] = (await tx.execute(sql`
      select b.code as block, r.number as room, r.floor
        from hostel_allocations a join hostel_rooms r on r.id = a.room_id join hostel_blocks b on b.id = r.block_id
       where a.student_id = ${studentId} and a.vacated_on is null limit 1`)).rows as { block: string; room: string; floor: number }[]
    const f = (await loadFacts(tx, tenant, [studentId], now, night)).get(studentId)!
    const shown = derivePresence({ ...f, pastCurfew: time >= p.curfewTime })

    const cases = (await tx.execute(sql`
      select night::text as night, resolution,
             case when resolved_at is null then null else floor(extract(epoch from (resolved_at - opened_at)) / 60)::int end as minutes
        from hostel_curfew_cases
       where student_id = ${studentId} and night >= (${day}::date - ${CASE_DAYS}::int)
       order by night desc`)).rows as { night: string; resolution: string | null; minutes: number | null }[]

    const records = (await tx.execute(sql`
      select id, points, action, reason, created_at as "createdAt", withdrawn_at as "withdrawnAt", withdraw_reason as "withdrawReason"
        from hostel_discipline where student_id = ${studentId} order by created_at desc`)).rows as Record<string, unknown>[]
    const since = new Date(now.getTime() - POINT_DAYS * 86_400_000)
    const activePoints = records
      .filter((r) => !r.withdrawnAt && new Date(r.createdAt as string) >= since)
      .reduce((n, r) => n + Number(r.points), 0)

    const leave = (await tx.execute(sql`
      select from_on::text as "fromOn", to_on::text as "toOn", reason from hostel_leaves
       where student_id = ${studentId} and to_on >= ${day}::date order by from_on`)).rows as { fromOn: string; toOn: string; reason: string }[]

    const [prof] = (await tx.execute(sql`select to_regclass('public.academic_student_profiles') is not null as there`)).rows as { there: boolean }[]
    const contact = prof?.there
      ? ((await tx.execute(sql`select emergency_contact from academic_student_profiles where student_id = ${studentId}`)).rows as { emergency_contact: string | null }[])[0]?.emergency_contact ?? null
      : null

    const issues = (await tx.execute(sql`
      select id, category, status, due_at from hostel_tickets
       where student_id = ${studentId} and status not in ('closed', 'cancelled') order by due_at, id`)).rows as { id: string; category: string; status: string; due_at: Date | string }[]
    const cats = await categoryMap(tx, tenant)

    return {
      studentId,
      name: who.name,
      block: home?.block ?? null,
      room: home?.room ?? null,
      floor: home ? Number(home.floor) : null,
      presence: { status: shown.status, label: shown.label, sharing: f.sharing },
      lateComing: {
        count: cases.length,
        cases: cases.map((c) => ({ night: c.night, minutesToResolution: c.minutes === null ? null : Number(c.minutes), resolution: c.resolution })),
      },
      discipline: { activePoints, records: records.map(row) },
      onLeaveNow: f.onLeave,
      leave,
      openIssues: issues.map((t) => ({ id: t.id, ref: refOf(t.id), category: cats.get(t.category)?.label ?? t.category, status: t.status, dueAt: at(t.due_at).toISOString() })),
      emergencyContact: contact,
      canRecordDiscipline: await mayRecord(tx, tenant, actor, studentId),
    }
  })
}

/** Record a disciplinary point against a resident: administrators, a chief, or the block's own warden (D1358). */
export async function recordDiscipline(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = recordDisciplineSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    await assertStudentInScope(tx, tenant, actor, d.studentId)
    const [who] = (await tx.execute(sql`select id from users where id = ${d.studentId} and role = 'student'`)).rows
    if (!who) throw new HostelError(404, 'no_such_resident', 'no such resident')
    const [bed] = (await tx.execute(sql`select 1 from hostel_allocations where student_id = ${d.studentId} and vacated_on is null limit 1`)).rows
    if (!bed) throw new HostelError(400, 'not_a_resident', 'that student has no bed in the hostel')
    if (!(await mayRecord(tx, tenant, actor, d.studentId))) {
      throw new HostelError(403, 'forbidden', 'only a block warden, the chief warden or an administrator may record discipline')
    }
    const [r] = (await tx.execute(sql`
      insert into hostel_discipline (institution_id, student_id, points, action, reason, recorded_by)
      values (${tenant}, ${d.studentId}, ${d.points}, ${d.action}, ${d.reason}, ${actor.id})
      returning id, student_id as "studentId", points, action, reason, recorded_by as "recordedBy", created_at as "createdAt"`)).rows as {
      id: string; studentId: string; points: number; action: string; reason: string; recordedBy: string; createdAt: Date | string
    }[]
    // The audit row says that and how much, not why: the reason is the resident's data and goes with an erasure.
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.discipline_recorded',
      entity: 'hostel_discipline',
      entityId: r!.id,
      reason: 'disciplinary record',
      detail: { studentId: d.studentId, points: d.points, action: d.action },
    })
    return { ...r!, points: Number(r!.points) }
  })
}

/** Withdraw a record (never delete it): administrators and the chief warden only (D1358). */
export async function withdrawDiscipline(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = withdrawDisciplineSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const s = await scopeOf(tx, tenant, actor)
    if (s.none) throw new HostelError(403, 'no_scope', 'you have no hostel block assigned')
    if (!s.chief) throw new HostelError(403, 'forbidden', 'only the chief warden or an administrator may withdraw a record')
    const [rec] = (await tx.execute(sql`select id, student_id, withdrawn_at from hostel_discipline where id = ${d.id} for update`)).rows as { id: string; student_id: string; withdrawn_at: Date | null }[]
    if (!rec) throw new HostelError(404, 'no_such_record', 'no such record')
    if (rec.withdrawn_at) throw new HostelError(409, 'already_withdrawn', 'this record is already withdrawn')
    const [r] = (await tx.execute(sql`
      update hostel_discipline set withdrawn_at = now(), withdrawn_by = ${actor.id}, withdraw_reason = ${d.reason}
       where id = ${d.id}
      returning id, student_id as "studentId", withdrawn_at as "withdrawnAt", withdrawn_by as "withdrawnBy"`)).rows as {
      id: string; studentId: string; withdrawnAt: Date | string; withdrawnBy: string
    }[]
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.discipline_withdrawn',
      entity: 'hostel_discipline',
      entityId: d.id,
      reason: 'disciplinary record withdrawn',
      detail: { studentId: rec.student_id },
    })
    return r!
  })
}
