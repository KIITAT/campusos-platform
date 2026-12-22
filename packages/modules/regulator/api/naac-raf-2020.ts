import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { finalYears, programmes } from './aishe-2024-25'
import { certificates, declarations, joined, onDate } from './roll'
import { cohortYearsOf } from './cohort'
import { hasTable, requireAdmin, type Actor, type Tx } from './common'
import { gapsTable, GAP, type ReturnTable } from './returns'
import { academicYearLabel } from './years'

/**
 * NAAC Revised Accreditation Framework 2020, affiliated colleges (decision 2185): the quantitative metrics the
 * records can fill, over the five academic years ending at `lastYear`. School programmes are left out.
 */

/** `100 * n / d` to 2 decimals, half up, in integers; the gap marker when there is nothing to divide by. */
export const percent = (n: number, d: number): string => (d ? (Math.floor((n * 20000 + d) / (2 * d)) / 100).toFixed(2) : GAP)

export async function naacReturn(actor: Actor, input: { lastYear: number }): Promise<ReturnTable[]> {
  const tenant = requireAdmin(actor)
  const years = [4, 3, 2, 1, 0].map((k) => input.lastYear - k)
  return withTenant(tenant, async (tx) => {
    const progs = await programmes(tx)
    const ids = new Set(progs.map((p) => p.id))
    const metric = (id: string, title: string, columns: string[], rows: (string | number)[][]): ReturnTable => ({ id, title, dcfRef: id, columns, rows })

    const decls = await declarations(tx)
    const cohorts = await cohortYearsOf(tx, [...new Set(decls.map((d) => d.studentId))])
    const admissions = joined(decls).filter((d) => ids.has(d.programId))
    const admitted = (y: number) => admissions.filter((d) => cohorts.get(`${d.studentId}:${d.programId}`) === y)

    const intakes = (await tx.execute(sql`select program_id, academic_year, sanctioned from regulator_intakes`)).rows as { program_id: string; academic_year: number; sanctioned: number }[]
    const posts = new Map(
      ((await tx.execute(sql`select academic_year, sanctioned_teaching from regulator_posts`)).rows as { academic_year: number; sanctioned_teaching: number }[]).map((r) => [r.academic_year, r.sanctioned_teaching]),
    )
    const teachers = await fullTimeTeachers(tx, years)
    const progressed = (await tx.execute(sql`
      select g.student_id, g.academic_year, g.kind, g.detail, u.name from regulator_progressions g join users u on u.id = g.student_id
       order by g.academic_year, u.name`)).rows as { student_id: string; academic_year: number; kind: string; detail: string; name: string | null }[]

    const certs = await certificates(tx)
    const haveCerts = certs !== null
    const graduates = (y: number) => [...new Set((certs ?? []).filter((c) => c.year === y && ids.has(c.programId)).map((c) => c.studentId))]
    const havePlacement = await hasTable(tx, 'placement_offers')
    const placed = new Set(
      havePlacement ? ((await tx.execute(sql`select distinct student_id from placement_offers where status = 'accepted'`)).rows as { student_id: string }[]).map((r) => r.student_id) : [],
    )

    const qualified = progressed.filter((p) => p.kind === 'qualifying_exam' && years.includes(p.academic_year))
    const results: (string | number)[][] = []
    const enrolled: (string | number)[][] = []
    const byYear = await finalYears(tx, progs, years, decls, cohorts, certs)
    for (const y of years) {
      const { finals, passedBy } = byYear.get(y)!
      const count = (m: Map<string, unknown[]>) => [...m.values()].reduce((a, l) => a + l.length, 0)
      const appeared = count(finals)
      const passed = passedBy ? count(passedBy) : null
      results.push([academicYearLabel(y), appeared, passed ?? GAP, passed === null ? GAP : percent(passed, appeared)])
      const students = onDate(decls, `${y}-09-30`, ids).length
      const t = teachers?.get(y)
      enrolled.push([academicYearLabel(y), students, t?.total ?? GAP, t?.total ? percent(students, t.total * 100) : GAP])
    }

    const examinations = await hasTable(tx, 'exam_programme_outcomes')
    return [
      metric('2.1.1', 'Students admitted against sanctioned intake', ['Year', 'Sanctioned intake', 'Admitted', 'Percentage'], years.map((y) => {
        const seats = intakes.filter((i) => i.academic_year === y && ids.has(i.program_id))
        const sanctioned = seats.reduce((a, i) => a + i.sanctioned, 0)
        const list = admitted(y)
        // Measured only over the programmes whose intake is entered (NEW-1616).
        const seated = new Set(seats.map((i) => i.program_id))
        return [academicYearLabel(y), seats.length ? sanctioned : GAP, list.length, percent(list.filter((d) => seated.has(d.programId)).length, sanctioned)]
      })),
      metric('2.1.2', 'Students admitted by category', ['Year', 'SC', 'ST', 'OBC', 'General', 'EWS (out of General)', 'Not recorded', 'Seats reserved'], years.map((y) => {
        const list = admitted(y)
        const of = (...c: (string | null)[]) => list.filter((d) => c.includes(d.category)).length
        return [academicYearLabel(y), of('sc'), of('st'), of('obc'), of('general', 'ews'), of('ews'), of(null), GAP]
      })),
      metric('2.2.1', 'Students per full-time teacher', ['Year', 'Students enrolled', 'Full-time teachers', 'Students per teacher'], enrolled),
      metric('2.4.1', 'Full-time teachers against sanctioned posts', ['Year', 'Full-time teachers', 'Sanctioned posts', 'Percentage'], years.map((y) => {
        const n = teachers?.get(y)?.total
        return [academicYearLabel(y), n ?? GAP, posts.get(y) ?? GAP, n === undefined ? GAP : percent(n, posts.get(y) ?? 0)]
      })),
      metric('2.4.2', 'Full-time teachers with a doctorate', ['Year', 'Full-time teachers', 'With Ph.D. or higher', 'Percentage'], years.map((y) => {
        const t = teachers?.get(y)
        return [academicYearLabel(y), t?.total ?? GAP, t?.doctors ?? GAP, t ? percent(t.doctors, t.total) : GAP]
      })),
      metric('2.6.3', 'Pass percentage of final-year students', ['Year', 'Appeared', 'Passed', 'Pass percentage'], results),
      metric('5.2.1', 'Placement of outgoing students', ['Year', 'Graduates', 'Placed', 'Percentage'], years.map((y) => {
        const g = graduates(y)
        const n = g.filter((s) => placed.has(s)).length
        const have = haveCerts && havePlacement
        return [academicYearLabel(y), haveCerts ? g.length : GAP, have ? n : GAP, have ? percent(n, g.length) : GAP]
      })),
      metric('5.2.2', 'Progression to higher education', ['Year', 'Graduates', 'Progressed the following year', 'Percentage'], years.map((y) => {
        const g = graduates(y)
        const next = new Set(progressed.filter((p) => p.kind === 'higher_studies' && p.academic_year === y + 1).map((p) => p.student_id))
        const n = g.filter((s) => next.has(s)).length
        return [academicYearLabel(y), haveCerts ? g.length : GAP, haveCerts ? n : GAP, haveCerts ? percent(n, g.length) : GAP]
      })),
      {
        ...metric('5.2.3', 'Students qualifying in state or national examinations', ['Year', 'Student', 'Examination'],
          qualified.map((p) => [academicYearLabel(p.academic_year), p.name ?? GAP, p.detail])),
        subjects: qualified.map((p) => ({ subjectId: p.student_id, entity: 'regulator_progressions', entityId: p.student_id })),
      },
      // 2.6.x: the officer attaches the attainment sheet; its calculation stays in Examinations.
      metric('2.6.x', 'Programme outcome attainment (annexure)', ['Programme code', 'Year', 'Attainment sheet'], examinations
        ? progs.flatMap((p) => years.map((y) => [p.code, academicYearLabel(y), `/api/v1/modules/examinations/outcomes/programme-attainment.csv?programId=${p.id}&year=${y}`]))
        : [['all', GAP, GAP]]),
      gapsTable([
        ['Criteria 1, 3, 4, 6 and 7', 'IQAC coordinator'],
        ['Qualitative metrics of criteria 2 and 5', 'IQAC coordinator'],
        ['2.1.2 seats reserved by category', 'Admissions office'],
        ...(teachers ? [] : ([['Teacher metrics (needs the Human Resources module)', 'Human resources office']] as [string, string][])),
        ...(haveCerts ? [] : ([['Pass, placement and progression figures (need the Ceremonies module)', 'Controller of examinations']] as [string, string][])),
      ]),
    ]
  })
}

/** Regular teaching staff on 30 September of each year, and how many of them hold a doctorate; null without HR. */
async function fullTimeTeachers(tx: Tx, years: number[]): Promise<Map<number, { total: number; doctors: number }> | null> {
  if (!(await hasTable(tx, 'hr_staff'))) return null
  const rows = (await tx.execute(sql`
    select s.joined_on::text as joined, s.left_on::text as gone, f.highest_qualification as q
      from hr_staff s join regulator_staff_facts f on f.staff_id = s.id
     where f.is_teaching and f.appointment = 'regular'`)).rows as { joined: string; gone: string | null; q: string | null }[]
  return new Map(
    years.map((y) => {
      const on = `${y}-09-30`
      const active = rows.filter((r) => r.joined <= on && (r.gone === null || r.gone > on))
      return [y, { total: active.length, doctors: active.filter((r) => r.q === 'phd' || r.q === 'post_doctoral').length }]
    }),
  )
}
