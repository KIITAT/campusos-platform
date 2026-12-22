import { param, type PluginPage } from '@campusos/module-framework'
import { listOfferings, listStructure, todayIST, type Actor as AcademicActor } from '@campusos/module-academic/api'
import { courseOutcomes, ExamError, getObeSettings, isAdmin, listExams, offeringAttainment, programmeAttainment, programmeOutcomes, type Actor } from './api'

const STAFF = ['institution_admin', 'super_admin', 'hod', 'faculty'] as const

/** What this person may not see, or what waits on re-finalisation, leaves its table empty rather than failing the page. */
const unlessRefused = <T>(p: Promise<T>): Promise<T | 'forbidden' | 'marks_recompute_required'> =>
  p.catch((e) => {
    if (e instanceof ExamError && (e.code === 'forbidden' || e.code === 'marks_recompute_required')) return e.code
    throw e
  })

/** Outcome-based education: course and programme outcomes, their mapping, and attainment (P3-02b). */
export const outcomePages: PluginPage[] = [
  {
    path: '/outcomes',
    title: 'Learning outcomes',
    menu: 'Outcomes',
    roles: [...STAFF],
    async load(actor, req) {
      const a = actor as Actor
      const structure = await listStructure(a as unknown as AcademicActor)
      const offerings = await listOfferings(a as unknown as AcademicActor)
      const courseId = param(req, 'courseId') ?? structure.courses[0]?.id
      const programId = param(req, 'programId') ?? structure.programs[0]?.id
      const offeringId = param(req, 'offeringId')
      const thisYear = Number(todayIST().slice(0, 4)) - (Number(todayIST().slice(5, 7)) < 6 ? 1 : 0)
      const year = Number(param(req, 'year') ?? thisYear)
      const co = courseId ? await courseOutcomes(a, courseId) : { outcomes: [] }
      const po = programId ? await programmeOutcomes(a, programId) : { outcomes: [] }
      const read = offeringId ? await unlessRefused(offeringAttainment(a, offeringId)) : null
      const att = typeof read === 'string' ? null : read
      const programmeRead = programId && param(req, 'year') ? await unlessRefused(programmeAttainment(a, { programId, academicYear: year })) : null
      const patt = typeof programmeRead === 'string' ? null : programmeRead
      // Whoever may read an offering's attainment may map its exams; a published one is frozen.
      const exams = offeringId && read !== 'forbidden' ? (await listExams(a, offeringId)).filter((e) => !e.everPublished && !e.publishedAt) : []
      const settings = isAdmin(a.role) ? await getObeSettings(a) : null
      const here = `/m/examinations/outcomes?courseId=${courseId ?? ''}&programId=${programId ?? ''}${offeringId ? `&offeringId=${offeringId}` : ''}`
      // One exam at a time, so that its ticks are the ones shown (V-3).
      const examId = (exams.find((e) => e.id === param(req, 'examId')) ?? exams[0])?.id
      return {
        examId: examId ?? '',
        examLinks: exams.map((e) => ({ label: e.name, href: `${here}&examId=${e.id}`, active: e.id === examId })),
        examCos: co.outcomes.filter((c) => c.exams.some((e) => e.examId === examId)).map((c) => c.id).join(','),
        mapOptions: [...co.outcomes.map((c) => ({ value: c.id, label: c.code })), { value: 'none', label: 'None of them' }],
        courseId: courseId ?? '',
        programId: programId ?? '',
        offeringId: offeringId ?? '',
        year: String(year),
        yearLinks: [thisYear - 2, thisYear - 1, thisYear].map((y) => ({ label: `${y}-${String((y + 1) % 100).padStart(2, '0')}`, href: `${here}&year=${y}`, active: y === year && !!param(req, 'year') })),
        examOptions: exams.filter((e) => e.id === examId).map((e) => ({ value: e.id, label: e.name })),
        settings,
        courseLinks: structure.courses.map((c) => ({ label: `${c.code} ${c.title}`, href: `/m/examinations/outcomes?courseId=${c.id}&programId=${programId ?? ''}`, active: c.id === courseId })),
        programmeLinks: structure.programs.map((p) => ({ label: p.code, href: `/m/examinations/outcomes?courseId=${courseId ?? ''}&programId=${p.id}`, active: p.id === programId })),
        offeringLinks: offerings.map((o) => ({ label: `${o.courseCode} ${o.sectionLabel} (${o.termCode})`, href: `/m/examinations/outcomes?courseId=${structure.courses.find((c) => c.code === o.courseCode)?.id ?? courseId ?? ''}&programId=${programId ?? ''}&offeringId=${o.id}` })),
        cos: co.outcomes.map((c) => ({
          code: c.code,
          statement: c.statement,
          pos: c.pos.map((p) => `${p.code} (${p.strength})`).join(', '),
          exams: c.exams.map((e) => e.name).join(', '),
        })),
        pos: po.outcomes.map((p) => ({ code: p.code, statement: p.statement })),
        coOptions: (co.outcomes as { id: string; code: string }[]).map((c) => ({ value: c.id, label: c.code })),
        poOptions: (po.outcomes as { id: string; code: string }[]).map((p) => ({ value: p.id, label: p.code })),
        attainment: (att?.outcomes ?? []).map((o) => ({ ...o, share: o.sharePercent === null ? '' : `${o.sharePercent}%`, level: o.level === null ? 'not assessed' : String(o.level) })),
        poAttainment: (patt?.outcomes ?? []).map((o) => ({ code: o.code, value: o.value === null ? 'no data' : o.value.toFixed(2), pairs: String(o.pairs) })),
        csv: offeringId ? [{ label: 'Download CO attainment (CSV)', href: `/api/v1/modules/examinations/outcomes/attainment.csv?offeringId=${offeringId}` }] : [],
        poCsv: patt ? [{ label: 'Download PO attainment (CSV)', href: `/api/v1/modules/examinations/outcomes/programme-attainment.csv?programId=${programId}&year=${year}` }] : [],
      }
    },
    sections: (data) => [
      { kind: 'note', tone: 'info', text: 'Outcomes are linked to exams before results are published; a published exam’s mapping is frozen. Attainment counts only published marks.' },
      { kind: 'links', title: 'Course', links: data.courseLinks as never },
      { kind: 'table', title: 'Course outcomes', rows: 'cos', empty: 'No outcomes for this course yet.', columns: [{ key: 'code', label: 'CO', kind: 'code' }, { key: 'statement', label: 'Statement' }, { key: 'pos', label: 'Supports' }, { key: 'exams', label: 'Assessed by' }] },
      {
        kind: 'form',
        title: 'Add a course outcome',
        submit: 'Save',
        path: '/outcomes/course-outcomes',
        fields: [
          { name: 'courseId', kind: 'hidden', label: '', value: String(data.courseId ?? '') },
          { name: 'id', label: 'Change an existing one (leave empty to add)', kind: 'select', options: 'coOptions', optional: true },
          { name: 'code', label: 'Code (CO1 to CO99)' },
          { name: 'statement', label: 'Statement', kind: 'textarea', rows: 2 },
        ],
      },
      {
        kind: 'form',
        title: 'Link a course outcome to a programme outcome',
        note: 'Strength 1 (low), 2 or 3 (high). Use the programme below to list its outcomes.',
        submit: 'Save link',
        path: '/outcomes/co-po',
        fields: [
          { name: 'coId', label: 'Course outcome', kind: 'select', options: 'coOptions' },
          { name: 'poId', label: 'Programme outcome', kind: 'select', options: 'poOptions' },
          { name: 'strength', label: 'Strength', kind: 'select', options: [{ value: '1', label: '1 low' }, { value: '2', label: '2 medium' }, { value: '3', label: '3 high' }, { value: 'none', label: 'Remove the link' }] },
        ],
      },
      { kind: 'form', title: 'Delete a course outcome', submit: 'Delete', path: '/outcomes/course-outcomes/delete', fields: [{ name: 'id', label: 'Course outcome', kind: 'select', options: 'coOptions' }] },
      { kind: 'links', title: 'Programme', links: data.programmeLinks as never },
      { kind: 'table', title: 'Programme outcomes', rows: 'pos', empty: 'No outcomes for this programme yet.', columns: [{ key: 'code', label: 'PO', kind: 'code' }, { key: 'statement', label: 'Statement' }] },
      {
        kind: 'form',
        title: 'Add a programme outcome',
        submit: 'Save',
        path: '/outcomes/programme-outcomes',
        fields: [
          { name: 'programId', kind: 'hidden', label: '', value: String(data.programId ?? '') },
          { name: 'id', label: 'Change an existing one (leave empty to add)', kind: 'select', options: 'poOptions', optional: true },
          { name: 'code', label: 'Code (PO1, PSO1)' },
          { name: 'statement', label: 'Statement', kind: 'textarea', rows: 2 },
        ],
      },
      { kind: 'form', title: 'Delete a programme outcome', submit: 'Delete', path: '/outcomes/programme-outcomes/delete', fields: [{ name: 'id', label: 'Programme outcome', kind: 'select', options: 'poOptions' }] },
      { kind: 'links', title: 'Outcome attainment: choose an offering', links: data.offeringLinks as never },
      { kind: 'links', title: 'Exam to map', links: data.examLinks as never },
      {
        kind: 'form',
        title: 'Say which outcomes an exam assesses',
        note: 'Choose an offering and an exam above, before its results are published. What is ticked replaces what the exam had; to clear it, tick only “None of them”.',
        submit: 'Save',
        path: '/outcomes/exam-map',
        fields: [
          { name: 'examId', label: 'Exam', kind: 'select', options: 'examOptions', value: String(data.examId ?? '') },
          { name: 'coIds', label: 'Course outcomes', kind: 'checkboxes', options: 'mapOptions', value: String(data.examCos ?? ''), optional: true },
        ],
      },
      { kind: 'table', title: 'CO attainment', rows: 'attainment', empty: 'Choose an offering with published, mapped exams.', columns: [{ key: 'code', label: 'CO', kind: 'code' }, { key: 'students', label: 'Students' }, { key: 'attained', label: 'Attained' }, { key: 'share', label: 'Share' }, { key: 'level', label: 'Level' }] },
      { kind: 'links', links: data.csv as never },
      { kind: 'links', title: 'Academic year', links: data.yearLinks as never },
      { kind: 'table', title: 'PO attainment', rows: 'poAttainment', empty: 'Choose an academic year above to see the programme’s attainment.', columns: [{ key: 'code', label: 'PO', kind: 'code' }, { key: 'value', label: 'Attainment (0 to 3)' }, { key: 'pairs', label: 'CO pairs' }] },
      { kind: 'links', links: data.poCsv as never },
      ...(data.settings
        ? [{
            kind: 'form' as const,
            title: 'Attainment thresholds',
            note: 'The share of marks a student needs, and the share of students needed for levels 1, 2 and 3.',
            submit: 'Save',
            path: '/outcomes/settings',
            fields: ([['targetPercent', 'Target marks (%)'], ['level1', 'Level 1 (% of students)'], ['level2', 'Level 2'], ['level3', 'Level 3']] as const).map(([name, label]) => ({
              name, label, kind: 'number' as const, step: 'any', value: String((data.settings as Record<string, number>)[name]),
            })),
          }]
        : []),
    ],
  },
]
