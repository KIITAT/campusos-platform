import { param, type PluginPage } from '@campusos/module-framework'
import { listOfferings, listStructure, type Actor as AcademicActor } from '@campusos/module-academic/api'
import { courseOutcomes, offeringAttainment, programmeAttainment, programmeOutcomes, type Actor } from './api'

const STAFF = ['institution_admin', 'super_admin', 'hod', 'faculty'] as const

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
      const year = Number(param(req, 'year') ?? new Date().getUTCFullYear() - (new Date().getUTCMonth() < 5 ? 1 : 0))
      const co = courseId ? await courseOutcomes(a, courseId) : { outcomes: [] }
      const po = programId ? await programmeOutcomes(a, programId) : { outcomes: [] }
      const att = offeringId ? await offeringAttainment(a, offeringId) : null
      const patt = programId && param(req, 'year') ? await programmeAttainment(a, { programId, academicYear: year }) : null
      return {
        courseId: courseId ?? '',
        programId: programId ?? '',
        offeringId: offeringId ?? '',
        year: String(year),
        courseLinks: structure.courses.map((c) => ({ label: `${c.code} ${c.title}`, href: `/m/examinations/outcomes?courseId=${c.id}&programId=${programId ?? ''}`, active: c.id === courseId })),
        programmeLinks: structure.programs.map((p) => ({ label: p.code, href: `/m/examinations/outcomes?courseId=${courseId ?? ''}&programId=${p.id}`, active: p.id === programId })),
        offeringLinks: offerings.map((o) => ({ label: `${o.courseCode} ${o.sectionLabel} (${o.termCode})`, href: `/m/examinations/outcomes?courseId=${courseId ?? ''}&programId=${programId ?? ''}&offeringId=${o.id}` })),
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
          { name: 'code', label: 'Code (CO1 to CO99)' },
          { name: 'statement', label: 'Statement', kind: 'textarea', rows: 2 },
        ],
      },
      {
        kind: 'form',
        title: 'Link a course outcome to a programme outcome',
        note: 'Strength 1 (low), 2 or 3 (high). Use the programme below to list its outcomes.',
        submit: 'Link',
        path: '/outcomes/co-po',
        fields: [
          { name: 'coId', label: 'Course outcome', kind: 'select', options: 'coOptions' },
          { name: 'poId', label: 'Programme outcome', kind: 'select', options: 'poOptions' },
          { name: 'strength', label: 'Strength', kind: 'select', options: [{ value: '1', label: '1 low' }, { value: '2', label: '2 medium' }, { value: '3', label: '3 high' }] },
        ],
      },
      { kind: 'links', title: 'Programme', links: data.programmeLinks as never },
      { kind: 'table', title: 'Programme outcomes', rows: 'pos', empty: 'No outcomes for this programme yet.', columns: [{ key: 'code', label: 'PO', kind: 'code' }, { key: 'statement', label: 'Statement' }] },
      {
        kind: 'form',
        title: 'Add a programme outcome',
        submit: 'Save',
        path: '/outcomes/programme-outcomes',
        fields: [
          { name: 'programId', kind: 'hidden', label: '', value: String(data.programId ?? '') },
          { name: 'code', label: 'Code (PO1, PSO1)' },
          { name: 'statement', label: 'Statement', kind: 'textarea', rows: 2 },
        ],
      },
      { kind: 'links', title: 'Outcome attainment: choose an offering', links: data.offeringLinks as never },
      { kind: 'table', title: 'CO attainment', rows: 'attainment', empty: 'Choose an offering with published, mapped exams.', columns: [{ key: 'code', label: 'CO', kind: 'code' }, { key: 'students', label: 'Students' }, { key: 'attained', label: 'Attained' }, { key: 'share', label: 'Share' }, { key: 'level', label: 'Level' }] },
      { kind: 'links', links: data.csv as never },
      { kind: 'table', title: 'PO attainment', rows: 'poAttainment', empty: 'Add &year=YYYY to the address to see a programme’s attainment for an academic year.', columns: [{ key: 'code', label: 'PO', kind: 'code' }, { key: 'value', label: 'Attainment (0 to 3)' }, { key: 'pairs', label: 'CO pairs' }] },
      { kind: 'links', links: data.poCsv as never },
    ],
  },
]
