import { sql } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import { csvCell } from '@campusos/module-framework'
import {
  ExamError,
  isAdmin,
  lockedExam,
  tenantOf,
  type Actor,
  type MarkTx,
} from './operations'
import {
  deleteOutcomeSchema,
  mapExamSchema,
  offeringIdSchema,
  programmeYearSchema,
  saveCourseOutcomeSchema,
  saveObeSettingsSchema,
  saveProgrammeOutcomeSchema,
  setCoPoSchema,
} from './schemas'

/**
 * Outcome-based education (P3-02b, decisions 2176 to 2179): course outcomes (CO), programme outcomes (PO), how strongly
 * each CO supports each PO, which exams assess which CO, and the attainment worked out from published marks.
 * Foreign keys bypass row security, so every id a caller names is first read under `withTenant` (decision 2195).
 */

const MODULE = 'examinations'
const notFound = (what: string) => new ExamError(404, 'not_found', `no such ${what}`)
const forbidden = () => new ExamError(403, 'forbidden', 'not permitted')

export const OBE_DEFAULTS = { targetPercent: 60, level1: 50, level2: 60, level3: 70 }
export type ObeSettings = typeof OBE_DEFAULTS

const auditObe = (tx: MarkTx, actor: Actor, tenant: string, action: string, entity: string, entityId: string, detail: Record<string, unknown>) =>
  audit(tx, { institutionId: tenant, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: MODULE, action, entity, entityId, reason: action, detail })

/** Administrators, and the head of the department the thing belongs to. */
async function mayEdit(tx: MarkTx, actor: Actor, departmentId: string): Promise<boolean> {
  if (isAdmin(actor.role)) return true
  const r = await tx.execute(sql`select 1 from academic_departments where id = ${departmentId}::uuid and hod_user_id = ${actor.id}`)
  return r.rows.length > 0
}

async function courseDept(tx: MarkTx, courseId: string): Promise<string> {
  const r = await tx.execute(sql`select department_id from academic_courses where id = ${courseId}::uuid`)
  const row = r.rows[0] as { department_id: string } | undefined
  if (!row) throw notFound('course')
  return row.department_id
}

async function programmeDept(tx: MarkTx, programId: string): Promise<string> {
  const r = await tx.execute(sql`select department_id from academic_programs where id = ${programId}::uuid`)
  const row = r.rows[0] as { department_id: string } | undefined
  if (!row) throw notFound('programme')
  return row.department_id
}

const unique = (e: unknown, what: string): never => {
  if ((e as { cause?: { code?: string } }).cause?.code === '23505') throw new ExamError(409, 'outcome_exists', `${what} already has that code`)
  throw e
}

export async function saveCourseOutcome(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const data = saveCourseOutcomeSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    if (!(await mayEdit(tx, actor, await courseDept(tx, data.courseId)))) throw forbidden()
    let id = data.id
    try {
      if (id) {
        const r = await tx.execute(sql`update exam_course_outcomes set code = ${data.code}, statement = ${data.statement}
          where id = ${id}::uuid and course_id = ${data.courseId}::uuid returning id`)
        if (!r.rows.length) throw notFound('outcome')
      } else {
        const r = await tx.execute(sql`insert into exam_course_outcomes (institution_id, course_id, code, statement, created_by)
          values (${tenant}, ${data.courseId}::uuid, ${data.code}, ${data.statement}, ${actor.id}) returning id`)
        id = (r.rows[0] as { id: string }).id
      }
    } catch (e) {
      return unique(e, 'this course')
    }
    await auditObe(tx, actor, tenant, 'obe.course_outcome_saved', 'exam_course_outcomes', id!, { courseId: data.courseId, code: data.code })
    return { id: id! }
  })
}

export async function deleteCourseOutcome(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const { id } = deleteOutcomeSchema.parse(input)
  await withTenant(tenant, async (tx) => {
    const r = await tx.execute(sql`select course_id, code from exam_course_outcomes where id = ${id}::uuid`)
    const co = r.rows[0] as { course_id: string; code: string } | undefined
    if (!co) throw notFound('outcome')
    if (!(await mayEdit(tx, actor, await courseDept(tx, co.course_id)))) throw forbidden()
    // Each mapped exam is locked the way publishing locks it, in id order. The CO row is not locked first: mapping
    // holds the offering's lock before it needs that row, and the two would deadlock.
    const mapped = (await tx.execute(sql`select exam_id from exam_co_exams where co_id = ${id}::uuid order by exam_id`)).rows as { exam_id: string }[]
    for (const m of mapped) {
      const exam = await lockedExam(tx, tenant, m.exam_id)
      if (exam.everPublished || exam.publishedAt) throw frozen()
    }
    // Only the mappings checked above. One added meanwhile may be published by now: it holds the CO (ON DELETE
    // RESTRICT) and the delete below fails (NEW-1608).
    for (const m of mapped) await tx.execute(sql`delete from exam_co_exams where co_id = ${id}::uuid and exam_id = ${m.exam_id}::uuid`)
    await tx.execute(sql`delete from exam_course_outcomes where id = ${id}::uuid`)
    await auditObe(tx, actor, tenant, 'obe.course_outcome_deleted', 'exam_course_outcomes', id, { courseId: co.course_id, code: co.code })
  }).catch((e) => {
    // RESTRICT reports 23503, or 23001 from Postgres 18.
    if (/^23(001|503)$/.test((e as { cause?: { code?: string } }).cause?.code ?? '')) throw new ExamError(409, 'obe_mapping_changed', 'An exam was mapped to this outcome just now. Look again before deleting it.')
    throw e
  })
}

export async function saveProgrammeOutcome(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const data = saveProgrammeOutcomeSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    if (!(await mayEdit(tx, actor, await programmeDept(tx, data.programId)))) throw forbidden()
    let id = data.id
    try {
      if (id) {
        const r = await tx.execute(sql`update exam_programme_outcomes set code = ${data.code}, statement = ${data.statement}
          where id = ${id}::uuid and program_id = ${data.programId}::uuid returning id`)
        if (!r.rows.length) throw notFound('outcome')
      } else {
        const r = await tx.execute(sql`insert into exam_programme_outcomes (institution_id, program_id, code, statement, created_by)
          values (${tenant}, ${data.programId}::uuid, ${data.code}, ${data.statement}, ${actor.id}) returning id`)
        id = (r.rows[0] as { id: string }).id
      }
    } catch (e) {
      return unique(e, 'this programme')
    }
    await auditObe(tx, actor, tenant, 'obe.programme_outcome_saved', 'exam_programme_outcomes', id!, { programId: data.programId, code: data.code })
    return { id: id! }
  })
}

export async function deleteProgrammeOutcome(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const { id } = deleteOutcomeSchema.parse(input)
  await withTenant(tenant, async (tx) => {
    const r = await tx.execute(sql`select program_id, code from exam_programme_outcomes where id = ${id}::uuid`)
    const po = r.rows[0] as { program_id: string; code: string } | undefined
    if (!po) throw notFound('outcome')
    if (!(await mayEdit(tx, actor, await programmeDept(tx, po.program_id)))) throw forbidden()
    await tx.execute(sql`delete from exam_programme_outcomes where id = ${id}::uuid`)
    await auditObe(tx, actor, tenant, 'obe.programme_outcome_deleted', 'exam_programme_outcomes', id, { programId: po.program_id, code: po.code })
  })
}

/** Set, change or (strength null) remove how strongly a CO supports a PO. */
export async function setCoPo(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const data = setCoPoSchema.parse(input)
  await withTenant(tenant, async (tx) => {
    const co = (await tx.execute(sql`select course_id from exam_course_outcomes where id = ${data.coId}::uuid`)).rows[0] as { course_id: string } | undefined
    const po = (await tx.execute(sql`select 1 from exam_programme_outcomes where id = ${data.poId}::uuid`)).rows[0]
    if (!co || !po) throw notFound('outcome')
    if (!(await mayEdit(tx, actor, await courseDept(tx, co.course_id)))) throw forbidden()
    if (data.strength === null) {
      await tx.execute(sql`delete from exam_co_po where co_id = ${data.coId}::uuid and po_id = ${data.poId}::uuid`)
    } else {
      await tx.execute(sql`insert into exam_co_po (institution_id, co_id, po_id, strength) values (${tenant}, ${data.coId}::uuid, ${data.poId}::uuid, ${data.strength})
        on conflict (co_id, po_id) do update set strength = excluded.strength`)
    }
    await auditObe(tx, actor, tenant, 'obe.co_po_set', 'exam_co_po', data.coId, { coId: data.coId, poId: data.poId, strength: data.strength })
  })
}

const frozen = () => new ExamError(409, 'obe_mapping_frozen', 'Results for this exam are published; its outcome mapping cannot change.')

/** Replace the set of COs an exam assesses. Refused once results were ever published (decision 2179). */
export async function mapExam(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const data = mapExamSchema.parse(input)
  await withTenant(tenant, async (tx) => {
    const exam = await lockedExam(tx, tenant, data.examId)
    const off = (await tx.execute(sql`select o.faculty_user_id, o.course_id, c.department_id from academic_offerings o
      join academic_courses c on c.id = o.course_id where o.id = ${exam.offeringId}::uuid`)).rows[0] as { faculty_user_id: string | null; course_id: string; department_id: string }
    if (off.faculty_user_id !== actor.id && !(await mayEdit(tx, actor, off.department_id))) {
      throw new ExamError(403, 'not_your_offering', 'that is not your course')
    }
    if (exam.everPublished || exam.publishedAt) throw frozen()
    const coIds = [...new Set(data.coIds)]
    if (coIds.length) {
      const ids = JSON.stringify(coIds)
      const found = (await tx.execute(sql`select id, course_id from exam_course_outcomes where id in (select jsonb_array_elements_text(${ids}::jsonb)::uuid)`)).rows as { id: string; course_id: string }[]
      if (found.length !== coIds.length) throw notFound('outcome')
      if (found.some((f) => f.course_id !== off.course_id)) throw new ExamError(400, 'invalid', 'an outcome of another course cannot be mapped to this exam')
    }
    await tx.execute(sql`delete from exam_co_exams where exam_id = ${data.examId}::uuid`)
    for (const c of coIds) {
      await tx.execute(sql`insert into exam_co_exams (institution_id, exam_id, co_id) values (${tenant}, ${data.examId}::uuid, ${c}::uuid)`)
    }
    await auditObe(tx, actor, tenant, 'obe.exam_mapped', 'exams', data.examId, { examId: data.examId, coIds })
  })
}

export async function obeSettings(tx: MarkTx): Promise<ObeSettings> {
  const r = (await tx.execute(sql`select target_percent::float8 as t, level1::float8 as l1, level2::float8 as l2, level3::float8 as l3 from exam_obe_settings limit 1`)).rows[0] as
    | { t: number; l1: number; l2: number; l3: number }
    | undefined
  return r ? { targetPercent: r.t, level1: r.l1, level2: r.l2, level3: r.l3 } : OBE_DEFAULTS
}

export async function getObeSettings(actor: Actor): Promise<ObeSettings> {
  const tenant = tenantOf(actor)
  if (!isAdmin(actor.role)) throw forbidden()
  return withTenant(tenant, obeSettings)
}

export async function saveObeSettings(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!isAdmin(actor.role)) throw forbidden()
  const d = saveObeSettingsSchema.parse(input)
  await withTenant(tenant, async (tx) => {
    await tx.execute(sql`insert into exam_obe_settings (institution_id, target_percent, level1, level2, level3)
      values (${tenant}, ${d.targetPercent}, ${d.level1}, ${d.level2}, ${d.level3})
      on conflict (institution_id) do update set target_percent = excluded.target_percent, level1 = excluded.level1, level2 = excluded.level2, level3 = excluded.level3`)
    await auditObe(tx, actor, tenant, 'obe.settings_saved', 'exam_obe_settings', tenant, d)
  })
}

export interface CourseOutcomeView {
  id: string
  code: string
  statement: string
  pos: { poId: string; code: string; strength: number }[]
  exams: { examId: string; name: string; offeringId: string; published: boolean }[]
}

/** A course's outcomes with their PO links and the exams mapped to them. Staff read; others are refused. */
export async function courseOutcomes(actor: Actor, courseId: string): Promise<{ courseId: string; outcomes: CourseOutcomeView[] }> {
  const tenant = tenantOf(actor)
  if (actor.role === 'student' || actor.role === 'parent') throw forbidden()
  return withTenant(tenant, async (tx) => {
    await courseDept(tx, courseId)
    const cos = (await tx.execute(sql`select id, code, statement from exam_course_outcomes where course_id = ${courseId}::uuid order by length(code), code`)).rows as { id: string; code: string; statement: string }[]
    const pos = (await tx.execute(sql`select cp.co_id, cp.po_id, po.code, cp.strength from exam_co_po cp
      join exam_programme_outcomes po on po.id = cp.po_id join exam_course_outcomes co on co.id = cp.co_id where co.course_id = ${courseId}::uuid order by po.code`)).rows as { co_id: string; po_id: string; code: string; strength: number }[]
    const exs = (await tx.execute(sql`select ce.co_id, e.id as exam_id, e.name, e.offering_id, (e.published_at is not null) as published
      from exam_co_exams ce join exams e on e.id = ce.exam_id join exam_course_outcomes co on co.id = ce.co_id where co.course_id = ${courseId}::uuid order by e.name`)).rows as {
      co_id: string; exam_id: string; name: string; offering_id: string; published: boolean
    }[]
    return {
      courseId,
      outcomes: cos.map((c) => ({
        ...c,
        pos: pos.filter((p) => p.co_id === c.id).map((p) => ({ poId: p.po_id, code: p.code, strength: p.strength })),
        exams: exs.filter((x) => x.co_id === c.id).map((x) => ({ examId: x.exam_id, name: x.name, offeringId: x.offering_id, published: x.published })),
      })),
    }
  })
}

export async function programmeOutcomes(actor: Actor, programId: string) {
  const tenant = tenantOf(actor)
  if (actor.role === 'student' || actor.role === 'parent') throw forbidden()
  return withTenant(tenant, async (tx) => {
    await programmeDept(tx, programId)
    const rows = (await tx.execute(sql`select id, code, statement from exam_programme_outcomes where program_id = ${programId}::uuid order by code ~ '^PSO', length(code), code`)).rows as { id: string; code: string; statement: string }[]
    return { programId, outcomes: rows }
  })
}

// --- attainment (decisions 2177 and 2178) ----------------------------------------

export interface CoAttainment {
  offeringId: string
  coId: string
  code: string
  statement: string
  students: number
  attained: number
  /** Two decimals; null when no published exam is mapped to the CO. */
  sharePercent: number | null
  level: 0 | 1 | 2 | 3 | null
}

const levelOf = (attained: number, counted: number, s: ObeSettings): 0 | 1 | 2 | 3 | null => {
  if (counted === 0) return null
  // Compared as 100 x attained >= level x counted, so no rounding decides a level.
  if (100 * attained >= s.level3 * counted) return 3
  if (100 * attained >= s.level2 * counted) return 2
  if (100 * attained >= s.level1 * counted) return 1
  return 0
}

/**
 * Set-based attainment for any number of offerings. A student counts for a CO when they have a mark row in at least one
 * of the CO's mapped, published exams; their score is the weighted share of those exams, an absent or empty mark counting
 * as nothing. Any mark awaiting re-finalisation stops the read (decision 2177).
 */
async function attainmentFor(tx: MarkTx, offeringIds: string[]): Promise<CoAttainment[]> {
  if (!offeringIds.length) return []
  const settings = await obeSettings(tx)
  const ids = JSON.stringify(offeringIds)
  const pending = await tx.execute(sql`select 1 from exam_marks m join exams e on e.id = m.exam_id
    where e.offering_id in (select jsonb_array_elements_text(${ids}::jsonb)::uuid) and e.published_at is not null and m.needs_recompute and exists (select 1 from exam_co_exams ce where ce.exam_id = e.id) limit 1`)
  if (pending.rows.length) throw new ExamError(409, 'marks_recompute_required', 'A revised mark is awaiting re-finalisation.')
  const rows = (await tx.execute(sql`
    with es as (
      select e.offering_id, ce.co_id, e.id as exam_id, e.max_marks, e.weight_percent
        from exams e join exam_co_exams ce on ce.exam_id = e.id
       where e.offering_id in (select jsonb_array_elements_text(${ids}::jsonb)::uuid) and e.published_at is not null),
    students as (
      select distinct es.offering_id, es.co_id, m.student_id from es join exam_marks m on m.exam_id = es.exam_id),
    scored as (
      select s.offering_id, s.co_id, s.student_id,
             sum(coalesce(m.obtained, 0) * es.weight_percent / es.max_marks) * 100 / sum(es.weight_percent) as pct
        from students s
        join es on es.offering_id = s.offering_id and es.co_id = s.co_id
        left join exam_marks m on m.exam_id = es.exam_id and m.student_id = s.student_id
       group by s.offering_id, s.co_id, s.student_id),
    tally as (
      select offering_id, co_id, count(*)::int as students, (count(*) filter (where round(pct, 6) >= ${settings.targetPercent}))::int as attained
        from scored group by offering_id, co_id)
    select o.id as offering_id, co.id as co_id, co.code, co.statement, coalesce(t.students, 0) as students, coalesce(t.attained, 0) as attained
      from academic_offerings o
      join exam_course_outcomes co on co.course_id = o.course_id
      left join tally t on t.offering_id = o.id and t.co_id = co.id
     where o.id in (select jsonb_array_elements_text(${ids}::jsonb)::uuid)
     order by o.id, length(co.code), co.code`)).rows as { offering_id: string; co_id: string; code: string; statement: string; students: number; attained: number }[]
  return rows.map((r) => ({
    offeringId: r.offering_id,
    coId: r.co_id,
    code: r.code,
    statement: r.statement,
    students: r.students,
    attained: r.attained,
    sharePercent: r.students ? Math.round((r.attained * 10000) / r.students) / 100 : null,
    level: levelOf(r.attained, r.students, settings),
  }))
}

/** May this person read attainment for an offering? Administrators, the department's head, the offering's own lecturer. */
async function mayReadOffering(tx: MarkTx, actor: Actor, offeringId: string): Promise<void> {
  const o = (await tx.execute(sql`select o.faculty_user_id, c.department_id from academic_offerings o join academic_courses c on c.id = o.course_id where o.id = ${offeringId}::uuid`)).rows[0] as
    | { faculty_user_id: string | null; department_id: string }
    | undefined
  if (!o) throw notFound('offering')
  if (o.faculty_user_id === actor.id || (await mayEdit(tx, actor, o.department_id))) return
  throw forbidden()
}

export async function offeringAttainment(actor: Actor, offeringId: string) {
  const tenant = tenantOf(actor)
  offeringIdSchema.parse(offeringId)
  return withTenant(tenant, async (tx) => {
    await mayReadOffering(tx, actor, offeringId)
    return { offeringId, settings: await obeSettings(tx), outcomes: await attainmentFor(tx, [offeringId]) }
  })
}

export interface PoAttainment {
  poId: string
  code: string
  statement: string
  /** 0 to 3, two decimals, half up; null when no CO with a level maps to it that year. */
  value: number | null
  pairs: number
}

/** PO attainment for a programme and academic year (decision 2178): the strength-weighted mean of CO levels. */
export async function programmeAttainment(actor: Actor, input: { programId: string; academicYear: number }) {
  const tenant = tenantOf(actor)
  programmeYearSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    if (!(await mayEdit(tx, actor, await programmeDept(tx, input.programId)))) throw forbidden()
    const offs = (await tx.execute(sql`select o.id from academic_offerings o
      join academic_sections s on s.id = o.section_id join academic_terms t on t.id = o.term_id
     where s.program_id = ${input.programId}::uuid
       and (extract(year from t.starts_on)::int - (extract(month from t.starts_on)::int < 6)::int) = ${input.academicYear}`)).rows as { id: string }[]
    const levels = await attainmentFor(tx, offs.map((o) => o.id))
    const pos = (await tx.execute(sql`select id, code, statement from exam_programme_outcomes where program_id = ${input.programId}::uuid order by code ~ '^PSO', length(code), code`)).rows as { id: string; code: string; statement: string }[]
    const links = (await tx.execute(sql`select cp.co_id, cp.po_id, cp.strength from exam_co_po cp join exam_programme_outcomes po on po.id = cp.po_id where po.program_id = ${input.programId}::uuid`)).rows as {
      co_id: string; po_id: string; strength: number
    }[]
    const outcomes: PoAttainment[] = pos.map((po) => {
      let num = 0
      let den = 0
      let pairs = 0
      for (const l of links.filter((x) => x.po_id === po.id)) {
        for (const a of levels.filter((x) => x.coId === l.co_id && x.level !== null)) {
          num += a.level! * l.strength
          den += l.strength
          pairs++
        }
      }
      // Half up in integers: (num / den) to two decimals.
      const value = den ? Math.floor((num * 200 + den) / (2 * den)) / 100 : null
      return { poId: po.id, code: po.code, statement: po.statement, value, pairs }
    })
    return { programId: input.programId, academicYear: input.academicYear, outcomes }
  })
}

const cell = (v: unknown) => csvCell(v === null || v === undefined ? '' : String(v))
const line = (cells: unknown[]) => cells.map(cell).join(',') + '\r\n'

export async function offeringAttainmentCsv(actor: Actor, offeringId: string): Promise<{ bytes: Uint8Array; name: string }> {
  const r = await offeringAttainment(actor, offeringId)
  const body = line(['CO', 'Statement', 'Students', 'Attained', 'Share %', 'Level']) + r.outcomes.map((o) => line([o.code, o.statement, o.students, o.attained, o.sharePercent, o.level])).join('')
  return { bytes: new TextEncoder().encode(body), name: `co-attainment-${offeringId.slice(0, 8)}.csv` }
}

export async function programmeAttainmentCsv(actor: Actor, input: { programId: string; academicYear: number }): Promise<{ bytes: Uint8Array; name: string }> {
  const r = await programmeAttainment(actor, input)
  const body = line(['PO', 'Statement', 'Attainment (0 to 3)', 'CO pairs']) + r.outcomes.map((o) => line([o.code, o.statement, o.value === null ? '' : o.value.toFixed(2), o.pairs])).join('')
  return { bytes: new TextEncoder().encode(body), name: `po-attainment-${input.academicYear}.csv` }
}
