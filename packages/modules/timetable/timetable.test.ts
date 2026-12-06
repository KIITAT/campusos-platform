import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { and, eq, gte, inArray, like, sql } from 'drizzle-orm'
import { auditLog, authDb, institutionModules, institutions, users, withTenant } from '@campusos/db'
import {
  addSectionMember,
  changeClass,
  createCourse,
  createDepartment,
  createOffering,
  createProgram,
  createRoom,
  createSection,
  createTerm,
  getTimetable,
  setCurrentTerm,
  type Actor as Academic,
} from '@campusos/module-academic/api'
import { classChanges, offerings, slots } from '@campusos/module-academic/schema'
import {
  TimetableError,
  addEligibility,
  addPeriod,
  addPin,
  addUnavailable,
  applyRun,
  buildInput,
  cancelRun,
  checkTerm,
  defaultNeeds,
  deleteEligibility,
  deleteNeed,
  deletePeriod,
  deletePin,
  deleteUnavailable,
  discardRun,
  finishSolve,
  generatePeriods,
  generateRun,
  importEligibility,
  listNeeds,
  listPeriods,
  listRuns,
  listSections,
  liveGrid,
  livePdf,
  myPdf,
  pinEntry,
  runDetail,
  runGrid,
  runPdf,
  setNeed,
  setRoom,
  setSection,
  setTeacher,
  solveSettled,
  updateSettings,
  workload,
  yearOfStudy,
  type Actor,
  type SolverResult,
} from './api'
import { runEntries, runs } from './schema'
import { pages } from './pages'

/**
 * The timetable end to end, against the database: a college set up, its week
 * drafted by the solver, checked against every rule the office gave it,
 * applied to the live slots, printed, and drafted again around a meeting that
 * has history.
 */

const SLUG = 'tt-test-'
let n = 0
const iso = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (d: string, k: number) => iso(new Date(Date.parse(`${d}T00:00:00Z`) + k * 86_400_000))

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function college() {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Timetable College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  // A finished solve is re-checked as a job's actor is, which wants the module on.
  await authDb.insert(institutionModules).values({ institutionId: id, moduleId: 'timetable', enabled: true })
  const names = ['adm', 'rao', 'sen', 'das', 'iyer', 'kaur', 'asha', 'bilal']
  const roles = ['institution_admin', 'faculty', 'faculty', 'faculty', 'faculty', 'faculty', 'student', 'student'] as const
  const people = await authDb
    .insert(users)
    .values(names.map((nm, k) => ({ email: `${nm}@${tag}.test`, institutionId: id, role: roles[k], name: `Dr ${nm[0]!.toUpperCase()}${nm.slice(1)}` })))
    .returning({ id: users.id, email: users.email })
  const u = Object.fromEntries(people.map((p) => [p.email!.split('@')[0]!, p.id])) as Record<string, string>
  const admin: Actor & Academic = { id: u.adm!, role: 'institution_admin', institutionId: id }
  const faculty = (who: string): Actor => ({ id: u[who]!, role: 'faculty', institutionId: id })

  const cse = await createDepartment(admin, { code: 'CSE', name: 'Computing' })
  const math = await createDepartment(admin, { code: 'MATH', name: 'Mathematics' })
  const bt = await createProgram(admin, { departmentId: cse.id, code: 'BT', name: 'B.Tech', level: 'undergraduate', durationTerms: 8 })
  const today = iso(new Date())
  const term = await createTerm(admin, { code: `T${n}`, name: 'Autumn', startsOn: addDays(today, -30), endsOn: addDays(today, 90) })
  await setCurrentTerm(admin, { termId: term.id })
  const room = async (code: string, capacity: number) => (await createRoom(admin, { code: `${code}-${n}`, capacity })).id
  const R = { r1: await room('R1', 70), r2: await room('R2', 70), r3: await room('R3', 70), lab: await room('LAB', 40), hall: await room('HALL', 150) }
  await setRoom(admin, { roomId: R.lab, kind: 'lab' })
  await setRoom(admin, { roomId: R.hall, kind: 'hall' })
  const course = async (code: string, dept: string, credits: number) =>
    (await createCourse(admin, { departmentId: dept, code: `${code}${n}`, title: code, credits })).id
  const C = {
    ds: await course('DS', cse.id, 4),
    os: await course('OS', cse.id, 3),
    m2: await course('MATH2', math.id, 3),
    lab: await course('DSLAB', cse.id, 2),
    m1: await course('MATH1', math.id, 4),
    intro: await course('INTRO', cse.id, 3),
  }
  const section = async (label: string, year: number) => (await createSection(admin, { programId: bt.id, label, admissionYear: year })).id
  const S = { a: await section('A', 2025), b: await section('B', 2025), a1: await section('A1', 2025), a2: await section('A2', 2025), f: await section('F', 2026) }
  await addSectionMember(admin, { sectionId: S.a, userId: u.asha! })
  await addSectionMember(admin, { sectionId: S.a1, userId: u.asha! })
  await addSectionMember(admin, { sectionId: S.a, userId: u.bilal! })
  await addSectionMember(admin, { sectionId: S.a2, userId: u.bilal! })
  await setSection(admin, { sectionId: S.a, expectedSize: 60 })
  await setSection(admin, { sectionId: S.a1, expectedSize: 30, parentSectionId: S.a })
  await setSection(admin, { sectionId: S.a2, expectedSize: 30, parentSectionId: S.a })
  await setSection(admin, { sectionId: S.b, expectedSize: 60 })
  await setSection(admin, { sectionId: S.f, expectedSize: 120 })
  const offer = async (c: string, s: string) => (await createOffering(admin, { termId: term.id, courseId: c, sectionId: s })).id
  const O = {
    aDs: await offer(C.ds, S.a),
    aOs: await offer(C.os, S.a),
    aM2: await offer(C.m2, S.a),
    a1Lab: await offer(C.lab, S.a1),
    a2Lab: await offer(C.lab, S.a2),
    bDs: await offer(C.ds, S.b),
    bOs: await offer(C.os, S.b),
    bM2: await offer(C.m2, S.b),
    fM1: await offer(C.m1, S.f),
    fIntro: await offer(C.intro, S.f),
  }
  return { id, u, admin, faculty, term, R, C, S, O, cse, math, bt }
}

test('the year of study turns over in the month the institution says', () => {
  assert.equal(yearOfStudy(2025, '2026-08-01', 7), 2)
  assert.equal(yearOfStudy(2025, '2026-01-05', 7), 1)
  assert.equal(yearOfStudy(2025, '2025-08-01', 7), 1)
  assert.equal(yearOfStudy(2024, '2026-03-01', 4), 2)
  assert.equal(yearOfStudy(2030, '2026-03-01', 7), 1)
})

test('a dated solve counts retained pupils and their overlaps only before promotion', async () => {
  const k = await college()
  const { admin, term } = k
  const school = await createProgram(admin, { departmentId: k.cse.id, code: 'VI', name: 'Class VI', level: 'school', durationTerms: 2 })
  const old = await createSection(admin, { programId: school.id, label: 'Old', admissionYear: 2025 })
  const next = await createSection(admin, { programId: school.id, label: 'New', admissionYear: 2026 })
  for (const section of [old, next]) await addSectionMember(admin, { sectionId: section.id, userId: k.u.asha! })
  const past = await createTerm(admin, { code: 'PAST', name: 'Before promotion', startsOn: addDays(term.startsOn, -90), endsOn: addDays(term.startsOn, -1) })
  await generatePeriods(admin, { days: ['1'], startsAt: '09:00', minutes: '50', count: '4' })
  for (const t of [past, term]) {
    for (const sectionId of [old.id, next.id, k.S.a1]) {
      const offering = await createOffering(admin, { termId: t.id, courseId: k.C.intro, sectionId })
      await setNeed(admin, { offeringId: offering.id, periodsPerWeek: '1' })
    }
  }
  await withTenant(k.id, (tx) => tx.execute(sql`update academic_sections
    set school_promoted_at = ${term.startsOn}::date::timestamp at time zone 'Asia/Kolkata' where id = ${old.id}`))
  const inputFor = (termId: string) => withTenant(k.id, (tx) => buildInput(tx, k.id, termId, { keepTeachers: true, keepLive: true }))
  const before = (await inputFor(past.id)).input
  const after = (await inputFor(term.id)).input
  const overlaps = (input: typeof after, a: string, b: string) => input.sectionConflicts?.some((pair) => pair.includes(a) && pair.includes(b))
  assert.equal(before.offerings.find((o) => o.sectionId === old.id)?.size, 1)
  assert.ok(overlaps(before, old.id, k.S.a1))
  assert.equal(after.offerings.find((o) => o.sectionId === old.id)?.size, 0)
  assert.equal(overlaps(after, old.id, k.S.a1), false)
  assert.ok(overlaps(after, next.id, k.S.a1))
  assert.equal((await listSections(admin)).find((s) => s.id === old.id)?.members, 0)
})

test('a college is set up, drafted, checked against every rule, applied and printed', async () => {
  const k = await college()
  const { admin, u, R, C, S, O, term } = k

  // The week: Monday to Friday, seven periods of fifty minutes, a short break and lunch.
  await generatePeriods(admin, { days: ['1', '2', '3', '4', '5'], startsAt: '09:00', minutes: '50', count: '7', breaks: '2:10, 4:40' })
  const week = await listPeriods(admin, {})
  assert.equal(week.periods.length, 35)
  assert.deepEqual(week.periods.filter((p) => p.dayOfWeek === 1).map((p) => p.startsAt), ['09:00', '09:50', '10:50', '11:40', '13:10', '14:00', '14:50'])

  // Who may teach what: by course and year, by department, by programme and year.
  await addEligibility(admin, { userId: u.rao, courseId: C.ds, yearOfStudy: '2', preference: '5' })
  await addEligibility(admin, { userId: u.sen, departmentId: k.cse.id, preference: '3' })
  await addEligibility(admin, { userId: u.das, departmentId: k.math.id, preference: '4' })
  await addEligibility(admin, { userId: u.iyer, courseId: C.lab, preference: '5' })
  await addEligibility(admin, { userId: u.kaur, programId: k.bt.id, yearOfStudy: '1', preference: '4' })
  await setTeacher(admin, { userId: u.sen, maxPerWeek: '20' })

  // What each class needs: labs in double periods in a lab; the rest from credits.
  await setNeed(admin, { offeringId: O.a1Lab, kind: 'lab', periodsPerWeek: '2', blockLength: '2', roomKind: 'lab' })
  await setNeed(admin, { offeringId: O.a2Lab, kind: 'lab', periodsPerWeek: '2', blockLength: '2', roomKind: 'lab' })
  await setNeed(admin, { offeringId: O.fM1, periodsPerWeek: '4', roomKind: 'hall' })
  await setNeed(admin, { offeringId: O.fIntro, periodsPerWeek: '3', roomKind: 'hall' })
  const filled = await defaultNeeds(admin, { termId: term.id })
  assert.equal(filled.added, 6)
  const needs = await listNeeds(admin, { termId: term.id })
  assert.equal(needs.find((x) => x.offeringId === O.aDs)!.summary, '4 lecture')
  assert.equal(needs.find((x) => x.offeringId === O.a1Lab)!.summary, '1x2 lab')
  assert.equal(needs.find((x) => x.offeringId === O.fM1)!.yearOfStudy, 1)
  assert.equal(needs.find((x) => x.offeringId === O.aDs)!.yearOfStudy, 2)

  // Dr Das never teaches on Mondays; B's Operating Systems is Dr Sen's; one of
  // A's Data Structures lectures is Tuesday first thing in R1.
  await addUnavailable(admin, { userId: u.das, dayOfWeek: '1', reason: 'research day' })
  await addPin(admin, { offeringId: O.bOs, facultyUserId: u.sen })
  await addPin(admin, { offeringId: O.aDs, dayOfWeek: '2', period: '1', roomId: R.r1 })

  const check = await checkTerm(admin, { termId: term.id })
  assert.equal(check.ready, true, JSON.stringify(check.problems))
  assert.equal(check.periodsPerWeek, 35)

  const draft = await generateRun(admin, { termId: term.id, seed: '5', iterations: '3000' })
  await solveSettled(draft.id)
  assert.match(draft.next, /^\/m\/timetable\/run\?id=/)

  const detail = await runDetail(admin, { runId: draft.id })
  assert.deepEqual(detail.unplaced, [])
  assert.deepEqual(detail.issues, [])
  const t = detail.run.teachers
  // Teachers by the rules: Dr Rao only second-year Data Structures, Dr Kaur only
  // first years, Dr Iyer the labs, Dr Das the mathematics, Dr Sen B's OS.
  assert.ok([u.rao, u.sen].includes(t[O.aDs]!))
  assert.equal(t[O.bOs], u.sen)
  assert.equal(t[O.a1Lab], u.iyer)
  assert.equal(t[O.a2Lab], u.iyer)
  assert.equal(t[O.aM2], u.das)
  assert.equal(t[O.bM2], u.das)
  assert.ok([u.das, u.kaur].includes(t[O.fM1]!), 'first-year maths: Dr Das (mathematics) or Dr Kaur (first years)')
  assert.ok([u.sen, u.kaur].includes(t[O.fIntro]!), 'first-year intro: Dr Sen (CSE) or Dr Kaur (first years), never Dr Rao')

  const entries = await withTenant(k.id, (tx) => tx.select().from(runEntries).where(eq(runEntries.runId, draft.id)))
  assert.equal(entries.length, 4 + 3 + 3 + 1 + 1 + 4 + 3 + 3 + 4 + 3)
  assert.ok(!entries.some((e) => e.facultyUserId === u.das && e.dayOfWeek === 1), 'Dr Das on a Monday')
  assert.ok(entries.some((e) => e.offeringId === O.aDs && e.dayOfWeek === 2 && e.period === 1 && e.roomId === R.r1 && e.fixed))
  for (const e of entries.filter((x) => x.needKind === 'lab')) {
    assert.equal(e.roomId, R.lab)
    assert.ok([1, 3, 5, 6].includes(e.period), `a double lab starting at period ${e.period} would cross a break`)
  }
  for (const e of entries.filter((x) => x.offeringId === O.fM1 || x.offeringId === O.fIntro)) assert.equal(e.roomId, R.hall)
  // A's lectures never meet A1's or A2's labs; the two labs may share a time.
  const at = (o: string) => entries.filter((e) => e.offeringId === o).flatMap((e) => Array.from({ length: e.length }, (_, j) => `${e.dayOfWeek}:${e.period + j}`))
  const aTimes = new Set([...at(O.aDs), ...at(O.aOs), ...at(O.aM2)])
  for (const x of [...at(O.a1Lab), ...at(O.a2Lab)]) assert.ok(!aTimes.has(x), `A meets during its batch's lab at ${x}`)

  // Read through each lens.
  const asA = await runGrid(admin, { runId: draft.id, sectionId: S.a })
  assert.ok(asA.grid)
  assert.equal(asA.grid!.rows.length, 7)
  assert.equal(asA.grid!.meetings.length, 10)
  assert.match(asA.grid!.rows[0]!.d2!, new RegExp(`DS${k.term.code.slice(1)}`))
  const asRao = await runGrid(admin, { runId: draft.id, teacherId: t[O.aDs]! })
  assert.ok(asRao.grid!.meetings.every((m) => m.facultyUserId === t[O.aDs]))
  assert.equal(asRao.index.sections.length, 5)
  const load = await workload(admin, { runId: draft.id })
  assert.ok(load.rows.every((r) => Number(r.busiestDay) <= Number(r.maxPerDay)))
  assert.equal(load.unstaffed, 0)

  // Printed, before and after.
  const paper = await runPdf(admin, { runId: draft.id, all: 'teachers' })
  assert.equal(new TextDecoder().decode(paper.bytes.slice(0, 5)), '%PDF-')

  // Applied: the live slots and the teachers are the draft's.
  const applied = await applyRun(admin, { runId: draft.id })
  assert.equal(applied.added, entries.length)
  const live = await getTimetable(admin)
  assert.equal(live.entries.length, entries.length)
  const offered = await withTenant(k.id, (tx) => tx.select().from(offerings).where(inArray(offerings.id, Object.values(O))))
  for (const o of offered) assert.equal(o.facultyUserId, t[o.id] ?? null)
  const iyerWeek = await liveGrid(k.faculty('iyer'), { sectionId: S.b }) // a teacher sees their own, whatever they ask
  assert.ok(iyerWeek.grid!.meetings.length === 2 && iyerWeek.grid!.meetings.every((m) => m.facultyUserId === u.iyer))
  const mine = await myPdf(k.faculty('iyer'))
  assert.equal(new TextDecoder().decode(mine.bytes.slice(0, 5)), '%PDF-')
  const everyone = await livePdf(admin, { all: 'sections' })
  assert.equal(new TextDecoder().decode(everyone.bytes.slice(0, 5)), '%PDF-')
  await assert.rejects(() => applyRun(admin, { runId: draft.id }), (e: unknown) => e instanceof TimetableError && e.code === 'not_a_draft')

  // A meeting gets history: a class change on it. The next draft keeps it,
  // locked, and applying that draft leaves it -- and its change -- in place.
  const [slot] = await withTenant(k.id, (tx) => tx.select().from(slots).where(eq(slots.offeringId, O.bDs)).limit(1))
  let on = addDays(iso(new Date()), 1)
  while (new Date(`${on}T00:00:00Z`).getUTCDay() !== slot!.dayOfWeek % 7) on = addDays(on, 1)
  await changeClass(admin, { slotId: slot!.id, onDate: on, kind: 'cancelled', reason: 'the teacher is at a conference' })
  const second = await generateRun(admin, { termId: term.id, seed: '9', iterations: '2000', keepTeachers: 'true' })
  await solveSettled(second.id)
  assert.deepEqual((await runDetail(admin, { runId: second.id })).unplaced, [])
  const kept = await withTenant(k.id, (tx) => tx.select().from(runEntries).where(eq(runEntries.runId, second.id)))
  assert.ok(kept.some((e) => e.locked && e.offeringId === O.bDs && e.dayOfWeek === slot!.dayOfWeek && e.startsAt.startsWith(slot!.startsAt.slice(0, 5))))
  await applyRun(admin, { runId: second.id })
  const still = await withTenant(k.id, (tx) => tx.select().from(slots).where(eq(slots.id, slot!.id)))
  assert.equal(still.length, 1, 'a meeting with history is never removed')
  const change = await withTenant(k.id, (tx) => tx.select().from(classChanges).where(eq(classChanges.slotId, slot!.id)))
  assert.equal(change.length, 1)
  const history = await listRuns(admin, { termId: term.id })
  assert.deepEqual(history.map((r) => r.status), ['applied', 'superseded'])

  // A draft's meeting kept for the next run, and a draft thrown away.
  const third = await generateRun(admin, { termId: term.id, seed: '3', iterations: '500' })
  await solveSettled(third.id)
  const [one] = await withTenant(k.id, (tx) => tx.select().from(runEntries).where(eq(runEntries.runId, third.id)).limit(1))
  await pinEntry(admin, { entryId: one!.id, keep: 'both' })
  await discardRun(admin, { runId: third.id })
  const [gone] = await withTenant(k.id, (tx) => tx.select().from(runs).where(eq(runs.id, third.id)))
  assert.equal(gone!.status, 'discarded')
})

test('only the office drafts and applies; a teacher marks only their own time', async () => {
  const k = await college()
  const rao = k.faculty('rao')
  await assert.rejects(() => generatePeriods(rao, { days: ['1'], startsAt: '09:00', minutes: '50', count: '6' }), (e: unknown) => e instanceof TimetableError && e.status === 403)
  await assert.rejects(() => generateRun(rao, { termId: k.term.id }), (e: unknown) => e instanceof TimetableError && e.status === 403)
  const own = await addUnavailable(rao, { dayOfWeek: '5', period: '7', reason: 'choir' })
  assert.equal(own.userId, k.u.rao)
  await assert.rejects(() => addUnavailable(rao, { roomId: k.R.r1, dayOfWeek: '5' }), (e: unknown) => e instanceof TimetableError && e.status === 403)
  await assert.rejects(() => addUnavailable(rao, { userId: k.u.sen, dayOfWeek: '5' }), (e: unknown) => e instanceof TimetableError && e.status === 403)
  // A term with no week laid out is not ready, and the solver says so.
  const check = await checkTerm(k.admin, { termId: k.term.id })
  assert.equal(check.ready, false)
  await assert.rejects(() => generateRun(k.admin, { termId: k.term.id }), (e: unknown) => e instanceof TimetableError && e.code === 'no_periods')
})

test('eligibility comes in from a spreadsheet, all of it or none', async () => {
  const k = await college()
  const csv = (s: string) => ({ file: { name: 'who.csv', type: 'text/csv', size: s.length, base64: Buffer.from(s).toString('base64') } })
  const tag = k.term.code.slice(1)
  const bad = `email,course,department,programme,year,preference\nrao@${k.id}.x,DS${tag},,,2,5\n`
  await assert.rejects(() => importEligibility(k.admin, csv(bad)), (e: unknown) => e instanceof TimetableError && e.code === 'bad_rows')
  const [rao] = await authDb.select({ email: users.email }).from(users).where(eq(users.id, k.u.rao!))
  const [sen] = await authDb.select({ email: users.email }).from(users).where(eq(users.id, k.u.sen!))
  const good = `email,course,department,programme,year,preference\n${rao!.email},DS${tag},,,2,5\n${sen!.email},,CSE,,,3\n${sen!.email},,,BT,1,4\n`
  const out = await importEligibility(k.admin, csv(good))
  assert.equal(out.imported, 3)
  // Importing the same file again changes nothing but the preferences.
  const again = await importEligibility(k.admin, csv(good.replace(',5\n', ',4\n')))
  assert.equal(again.imported, 3)
})

test('drafting returns before the solver has run (REL-01)', async () => {
  const k = await college()
  await generatePeriods(k.admin, { days: ['1', '2'], startsAt: '09:00', minutes: '60', count: '3' })
  await addEligibility(k.admin, { userId: k.u.rao, courseId: k.C.ds })
  await setNeed(k.admin, { offeringId: k.O.aDs, periodsPerWeek: '2' })
  const r = await generateRun(k.admin, { termId: k.term.id, seed: '5', iterations: '3000' })
  assert.equal((r as { status?: string }).status, 'solving')
  await solveSettled(r.id)
  const detail = await runDetail(k.admin, { runId: r.id })
  assert.equal(detail.run.status, 'draft')
})

const emptyResult = (): SolverResult => ({
  placements: [],
  unplaced: [],
  teachers: {},
  issues: [],
  cost: { total: 0, preference: 0, sameDay: 0, sectionGaps: 0, teacherGaps: 0, consecutive: 0, balance: 0, unstaffed: 0 },
  stats: { blocks: 0, placed: 0, iterations: 0, ms: 0, seed: 1, moves: { place: [0, 0], move: [0, 0], swap: [0, 0], teacher: [0, 0] } },
})

/** A run that is being drafted, as `generateRun` leaves it before the thread answers. */
async function solvingRun(k: Awaited<ReturnType<typeof college>>, deadline = sql`now() + interval '5 minutes'`) {
  const [run] = await withTenant(k.id, (tx) =>
    tx
      .insert(runs)
      .values({ institutionId: k.id, termId: k.term.id, status: 'solving', seed: 1, options: { offeringIds: [] }, teachers: {}, cost: {}, stats: {}, issues: [], unplaced: [], createdBy: k.admin.id, solveDeadline: deadline })
      .returning(),
  )
  return run!
}
const runOf = async (k: Awaited<ReturnType<typeof college>>, id: string) => (await withTenant(k.id, (tx) => tx.select().from(runs).where(eq(runs.id, id))))[0]!
const entriesOf = (k: Awaited<ReturnType<typeof college>>, id: string) => withTenant(k.id, (tx) => tx.select().from(runEntries).where(eq(runEntries.runId, id)))

test('one solve at a time per institution (REL-01)', async () => {
  const k = await college()
  await generatePeriods(k.admin, { days: ['1', '2'], startsAt: '09:00', minutes: '60', count: '3' })
  await addEligibility(k.admin, { userId: k.u.rao, courseId: k.C.ds })
  await setNeed(k.admin, { offeringId: k.O.aDs, periodsPerWeek: '2' })
  await solvingRun(k)
  await assert.rejects(() => generateRun(k.admin, { termId: k.term.id }), (e: unknown) => e instanceof TimetableError && e.status === 409 && e.code === 'solve_running')
})

test('a solve left behind by a stopped server is failed after its deadline (REL-01)', async () => {
  const k = await college()
  await generatePeriods(k.admin, { days: ['1', '2'], startsAt: '09:00', minutes: '60', count: '3' })
  await addEligibility(k.admin, { userId: k.u.rao, courseId: k.C.ds })
  await setNeed(k.admin, { offeringId: k.O.aDs, periodsPerWeek: '2' })
  const old = await solvingRun(k, sql`now() - interval '1 second'`)
  const next = await generateRun(k.admin, { termId: k.term.id, seed: '5', iterations: '200' })
  await solveSettled(next.id)
  const after = await runOf(k, old.id)
  assert.equal(after.status, 'failed')
  assert.equal(after.error, 'interrupted')
})

test('a cancelled solve saves nothing (REL-01)', async () => {
  const k = await college()
  const run = await solvingRun(k)
  await cancelRun(k.admin, { runId: run.id })
  assert.equal((await runOf(k, run.id)).status, 'cancelled')
  assert.equal(await finishSolve(k.id, k.admin.id, run.id, emptyResult(), new Map()), 'gone')
  assert.equal((await entriesOf(k, run.id)).length, 0)
  assert.equal((await runOf(k, run.id)).status, 'cancelled')
  await assert.rejects(() => cancelRun(k.admin, { runId: run.id }), (e: unknown) => e instanceof TimetableError && e.status === 409 && e.code === 'not_solving')
})

test('a solve finishes only in its own institution (REL-01)', async () => {
  const a = await college()
  const b = await college()
  const run = await solvingRun(a)
  assert.equal(await finishSolve(b.id, b.admin.id, run.id, emptyResult(), new Map()), 'gone')
  assert.equal((await runOf(a, run.id)).status, 'solving')
  assert.equal((await entriesOf(a, run.id)).length, 0)
  await assert.rejects(() => cancelRun(b.admin, { runId: run.id }), (e: unknown) => e instanceof TimetableError && e.status === 404)
  await assert.rejects(() => finishSolve('', a.admin.id, run.id, emptyResult(), new Map()), /no institution/)
  assert.equal((await runOf(a, run.id)).status, 'solving')
})

test('a solve is not saved for someone who lost the right to draft (REL-01)', async () => {
  const k = await college()
  const run = await solvingRun(k)
  await authDb.update(users).set({ role: 'faculty' }).where(eq(users.id, k.admin.id))
  assert.equal(await finishSolve(k.id, k.admin.id, run.id, emptyResult(), new Map()), 'refused')
  const after = await runOf(k, run.id)
  assert.equal(after.status, 'failed')
  assert.equal(after.error, 'not_permitted')
})

test('the solver limit is capped at 120 seconds (REL-01)', async () => {
  const k = await college()
  await assert.rejects(() => updateSettings(k.admin, { timeLimitSeconds: '121' }))
  const saved = await updateSettings(k.admin, { timeLimitSeconds: '120' })
  assert.equal(saved.timeLimitSeconds, 120)
})

test('a server drafts at most two timetables at once, even when requests arrive together (REL-01)', async () => {
  const ks = [await college(), await college(), await college()]
  for (const k of ks) {
    await generatePeriods(k.admin, { days: ['1', '2'], startsAt: '09:00', minutes: '60', count: '3' })
    await addEligibility(k.admin, { userId: k.u.rao, courseId: k.C.ds })
    await setNeed(k.admin, { offeringId: k.O.aDs, periodsPerWeek: '2' })
  }
  const outcomes = await Promise.allSettled(ks.map((k) => generateRun(k.admin, { termId: k.term.id, seed: '5', iterations: '200' })))
  for (const o of outcomes) if (o.status === 'fulfilled') await solveSettled(o.value.id)
  const busy = outcomes.filter((o) => o.status === 'rejected' && o.reason instanceof TimetableError && o.reason.code === 'solver_busy')
  assert.equal(busy.length, 1, JSON.stringify(outcomes.map((o) => o.status)))
  assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 2)
})

test('only the office cancels', async () => {
  const k = await college()
  const run = await solvingRun(k)
  await assert.rejects(() => cancelRun(k.faculty('rao'), { runId: run.id }), (e: unknown) => e instanceof TimetableError && e.status === 403)
})

test('declared pages load real timetable data and keep faculty views personal', async () => {
  const collegeData = await college()
  const { admin, term } = collegeData
  await generatePeriods(admin, { days: ['1', '7'], startsAt: '09:00', minutes: '60', count: '3' })
  await addEligibility(admin, { userId: collegeData.u.rao, courseId: collegeData.C.ds })
  await setNeed(admin, { offeringId: collegeData.O.aDs, periodsPerWeek: '2' })
  const unavailable = await addUnavailable(collegeData.faculty('rao'), { dayOfWeek: '5', reason: 'Research' })
  await addUnavailable(collegeData.faculty('sen'), { dayOfWeek: '6', reason: 'Other teacher' })
  const draft = await generateRun(admin, { termId: term.id, seed: '42', iterations: '50' })
  await solveSettled(draft.id)
  const loadPage = async (path: string, actor: Actor = admin, query = '') => {
    const page = pages.find(candidate => candidate.path === path)!
    const data = await page.load(actor, new Request(`https://college.test/m/timetable${path}?${query}`))
    const sections = page.sections(data)
    for (const section of sections) {
      if (section.kind === 'table') assert.ok(Array.isArray(data[section.rows]), `${path}: ${section.rows} must be loaded`)
      if (section.kind === 'form') {
        for (const field of section.fields) {
          if (typeof field.options === 'string') assert.ok(Array.isArray(data[field.options]), `${path}: ${field.options} must be loaded`)
        }
      }
    }
    return { data, sections, record: page.record?.(data) }
  }
  for (const page of pages.filter(candidate => candidate.roles.includes('institution_admin'))) {
    const result = await loadPage(page.path, admin, `id=${draft.id}&sectionId=${collegeData.S.a}`)
    if (page.path === '/run') {
      assert.match(result.record!.title, /Autumn/)
      assert.ok((result.data.meetingOptions as unknown[]).length > 0)
      assert.deepEqual((result.data.grid as { days: { day: number }[] }).days.map(day => day.day), [1, 7])
    }
  }
  await applyRun(admin, { runId: draft.id })
  const own = collegeData.faculty('rao')
  const facultyLive = await loadPage('/live', own, `teacherId=${collegeData.u.sen}`)
  assert.deepEqual(facultyLive.data.index, { sections: [], teachers: [], rooms: [] })
  assert.deepEqual(facultyLive.data.workload, [])
  const personal = await loadPage('/my', own)
  assert.ok((personal.data.grid as { meetings: unknown[] }).meetings.length > 0)
  const availability = await loadPage('/unavailable', own, `userId=${collegeData.u.sen}`)
  assert.deepEqual((availability.data.unavailable as { id: string }[]).map(row => row.id), [unavailable.id])
  const eligibility = await loadPage('/eligibility', own, `userId=${collegeData.u.sen}`)
  assert.ok((eligibility.data.eligibility as { userId: string }[]).every(row => row.userId === own.id))
  assert.ok(!eligibility.sections.some(section => section.kind === 'form' && section.method !== 'GET'))
})

// --- structural audit (AUD-06) ----------------------------------------------

test('timetable control operations leave an exact trail', async () => {
  const k = await college()
  const { admin, u, R, C, S, O, term } = k
  const mark = new Date(Math.floor(Number((await withTenant(k.id, (tx) => tx.execute<{ ms: string }>(sql`select extract(epoch from clock_timestamp()) * 1000 as ms`))).rows[0]!.ms)))
  const trail = () =>
    withTenant(k.id, (tx) =>
      tx.select().from(auditLog).where(and(eq(auditLog.moduleId, 'timetable'), gte(auditLog.at, mark))).orderBy(auditLog.at),
    )
  const some = async (action: string) => (await trail()).filter((r) => r.action === action)

  await updateSettings(admin, { maxPerDay: '5' })
  await generatePeriods(admin, { termId: term.id, days: ['1', '2', '3', '4', '5'], startsAt: '09:00', minutes: '50', count: '7', breaks: '2:10, 4:40' })
  const sat = await addPeriod(admin, { termId: term.id, dayOfWeek: '6', index: '1', startsAt: '09:00', endsAt: '09:50' })
  await deletePeriod(admin, { periodId: sat.id })
  await deletePeriod(admin, { periodId: sat.id })
  await setRoom(admin, { roomId: R.r1, kind: 'classroom' })
  await setSection(admin, { sectionId: S.b, expectedSize: '55' })
  await setTeacher(admin, { userId: u.sen, maxPerWeek: '20' })

  await addEligibility(admin, { userId: u.rao, courseId: C.ds, yearOfStudy: '2', preference: '5' })
  await addEligibility(admin, { userId: u.sen, departmentId: k.cse.id, preference: '3' })
  await addEligibility(admin, { userId: u.das, departmentId: k.math.id, preference: '4' })
  await addEligibility(admin, { userId: u.iyer, courseId: C.lab, preference: '5' })
  await addEligibility(admin, { userId: u.kaur, programId: k.bt.id, yearOfStudy: '1', preference: '4' })
  const extra = await addEligibility(admin, { userId: u.rao, departmentId: k.cse.id, preference: '2' })
  await deleteEligibility(admin, { id: extra.id })
  await deleteEligibility(admin, { id: extra.id })

  const csv = (s: string) => ({ file: { name: 'who.csv', type: 'text/csv', size: s.length, base64: Buffer.from(s).toString('base64') } })
  const tag = term.code.slice(1)
  const [rao] = await authDb.select({ email: users.email }).from(users).where(eq(users.id, u.rao!))
  const [sen] = await authDb.select({ email: users.email }).from(users).where(eq(users.id, u.sen!))
  const head = 'email,course,department,programme,year,preference\n'
  const imported = await importEligibility(admin, csv(`${head}${rao!.email},DS${tag},,,2,4\n${sen!.email},,CSE,,,3\n`))
  assert.equal(imported.imported, 2)
  await assert.rejects(() => importEligibility(admin, csv(`${head}nobody@x.test,DS${tag},,,2,4\n`)), (e: unknown) => e instanceof TimetableError && e.code === 'bad_rows')

  const away = await addUnavailable(admin, { userId: u.das, dayOfWeek: '1', reason: 'private fixture note' })
  const sens = await addUnavailable(admin, { userId: u.sen, dayOfWeek: '2' })
  await assert.rejects(() => deleteUnavailable(k.faculty('rao'), { id: sens.id }), (e: unknown) => e instanceof TimetableError && e.status === 403)
  await deleteUnavailable(admin, { id: away.id })
  await assert.rejects(() => deleteUnavailable(admin, { id: away.id }), (e: unknown) => e instanceof TimetableError && e.code === 'not_found')

  const lab = await setNeed(admin, { offeringId: O.a1Lab, kind: 'lab', periodsPerWeek: '2', blockLength: '2', roomKind: 'lab' })
  await setNeed(admin, { offeringId: O.fM1, periodsPerWeek: '4', roomKind: 'hall' })
  const filled = await defaultNeeds(admin, { termId: term.id })
  await deleteNeed(admin, { needId: lab.id })
  await deleteNeed(admin, { needId: lab.id })

  await addPin(admin, { offeringId: O.bOs, facultyUserId: u.sen })
  const swapped = await addPin(admin, { offeringId: O.bOs, facultyUserId: u.rao })
  const timed = await addPin(admin, { offeringId: O.aDs, dayOfWeek: '2', period: '1', roomId: R.r1 })
  await deletePin(admin, { pinId: timed.id })
  await deletePin(admin, { pinId: timed.id })

  const draft = await generateRun(admin, { termId: term.id, seed: '5', iterations: '300' })
  await solveSettled(draft.id)
  const [entry] = await withTenant(k.id, (tx) => tx.select().from(runEntries).where(eq(runEntries.runId, draft.id)).limit(1))
  await pinEntry(admin, { entryId: entry!.id, keep: 'time' })
  await discardRun(admin, { runId: draft.id })
  await assert.rejects(() => discardRun(admin, { runId: draft.id }), (e: unknown) => e instanceof TimetableError && e.code === 'not_a_draft')

  const t = await trail()
  const counts: Record<string, number> = {}
  for (const r of t) counts[r.action] = (counts[r.action] ?? 0) + 1
  assert.deepEqual(counts, {
    'settings.saved': 1, 'periods.generated': 1, 'period.added': 1, 'period.deleted': 1, 'room.configured': 1,
    'section.configured': 1, 'teacher.limits_set': 1, 'eligibility.added': 6, 'eligibility.deleted': 1,
    'eligibility.imported': 1, 'unavailability.added': 2, 'unavailability.deleted': 1, 'need.set': 2,
    'needs.defaulted': 1, 'need.deleted': 1, 'pin.added': 3, 'pin.deleted': 1, 'pin.kept_from_draft': 1, 'run.discarded': 1,
  })
  for (const r of t) {
    assert.equal(r.actorId, k.u.adm)
    assert.equal(r.moduleId, 'timetable')
  }
  const one = async (a: string) => (await some(a))[0]!
  const saved = await one('settings.saved')
  assert.equal(saved.entityId, k.id)
  assert.deepEqual(saved.detail, { maxPerDay: 5, maxPerWeek: 24, maxConsecutive: 3, yearStartsMonth: 7, timeLimitSeconds: 20 })
  const gen = await one('periods.generated')
  assert.equal(gen.entityId, term.id)
  assert.deepEqual(gen.detail, { termId: term.id, days: [1, 2, 3, 4, 5], removed: 0, added: 35 })
  assert.equal((await one('period.added')).entityId, sat.id)
  assert.equal((await one('period.deleted')).entityId, sat.id)
  assert.deepEqual((await one('room.configured')).detail, { kind: 'classroom', available: true })
  assert.deepEqual((await one('section.configured')).detail, { expectedSize: 55, parentSectionId: null })
  const limits = await one('teacher.limits_set')
  assert.equal(limits.entityId, u.sen)
  assert.deepEqual(limits.detail, { maxPerDay: null, maxPerWeek: 20, maxConsecutive: null })
  const imp = await one('eligibility.imported')
  assert.equal(imp.entityId, k.id)
  assert.deepEqual(imp.detail, { imported: 2 })
  assert.equal((await one('eligibility.deleted')).entityId, extra.id)
  assert.ok(!JSON.stringify(t).includes('private fixture note'))
  assert.equal((await one('needs.defaulted')).entityId, term.id)
  assert.equal((await one('needs.defaulted')).entity, 'academic_terms')
  assert.deepEqual((await one('needs.defaulted')).detail, { termId: term.id, kind: 'lecture', periodsPerCredit: 1, roomKind: 'classroom', added: filled.added })
  assert.equal((await one('need.deleted')).entityId, lab.id)
  const pins = await some('pin.added')
  assert.deepEqual((pins[0]!.detail as { replacedTeacherPins: number }).replacedTeacherPins, 0)
  assert.equal(pins[1]!.entityId, swapped.id)
  assert.deepEqual((pins[1]!.detail as { replacedTeacherPins: number }).replacedTeacherPins, 1)
  assert.equal((await one('pin.deleted')).entityId, timed.id)
  const kept = await one('pin.kept_from_draft')
  assert.equal((kept.detail as { entryId: string }).entryId, entry!.id)
  const discarded = await one('run.discarded')
  assert.equal(discarded.entityId, draft.id)
  assert.deepEqual(discarded.detail, { termId: term.id })
})
