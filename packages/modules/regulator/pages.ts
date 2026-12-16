import type { PluginField, PluginPage } from '@campusos/module-framework'
import { getSettings, listProgrammes, listStudentFacts, studentFacts, type Actor } from './api'

const ADMIN = ['institution_admin', 'super_admin'] as const

const GENDER = [{ value: 'M', label: 'Male' }, { value: 'F', label: 'Female' }, { value: 'T', label: 'Transgender' }]
const RELIGION = ['hindu', 'muslim', 'christian', 'sikh', 'buddhist', 'jain', 'parsi', 'other', 'not_stated'].map((v) => ({ value: v, label: v.replace('_', ' ') }))
const YES_NO = [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }]

const factFields: PluginField[] = [
  { name: 'gender', label: 'Gender', kind: 'select', options: GENDER, optional: true },
  { name: 'nameAsAadhaar', label: 'Name as on the Aadhaar card (the name only)', optional: true },
  { name: 'religion', label: 'Religion', kind: 'select', options: RELIGION, optional: true },
  { name: 'pwbd', label: 'Person with a disability', kind: 'select', options: YES_NO, optional: true },
  { name: 'disabilityCode', label: 'Disability type (1 to 21)', kind: 'number', optional: true },
  { name: 'disabilityCertificate', label: 'Has a disability certificate', kind: 'select', options: YES_NO, optional: true },
  { name: 'disabilityPercent', label: 'Disability percentage', kind: 'number', optional: true },
  { name: 'nationality', label: 'Nationality (two letters, IN for India)', optional: true },
  { name: 'domicileState', label: 'Domicile state (two letters)', optional: true },
  { name: 'motherTongue', label: 'Mother tongue', optional: true },
  { name: 'pen', label: 'Student code (PEN)', optional: true },
  { name: 'rteAdmitted', label: 'Admitted under RTE', kind: 'select', options: YES_NO, optional: true },
  { name: 'bpl', label: 'Below the poverty line', kind: 'select', options: YES_NO, optional: true },
]

export const pages: PluginPage[] = [
  {
    path: '/',
    title: 'Government returns',
    menu: 'Returns',
    roles: [...ADMIN],
    async load(actor) {
      const s = await getSettings(actor as Actor)
      const st = await listStudentFacts(actor as Actor)
      return {
        ...s,
        recorded: String(st.filter((r) => r.recorded).length),
        students: String(st.length),
        links: [
          { label: 'Student and staff facts', href: '/m/regulator/facts' },
          { label: 'Programmes and sanctioned intake', href: '/m/regulator/programmes' },
        ],
      }
    },
    sections: (data) => [
      {
        kind: 'note',
        tone: 'info',
        text: 'Statutory facts and the files and tables the regulators ask for, built from the records kept here. Nothing is sent to any government system from this screen: you build a file, upload it on the regulator’s portal, and record the result. No Aadhaar number is stored anywhere.',
      },
      { kind: 'figures', figures: [{ label: 'Students with facts recorded', value: String(data.recorded) }, { label: 'Students', value: String(data.students) }] },
      { kind: 'links', title: 'Set up', links: data.links as never },
      {
        kind: 'form',
        title: 'Codes the portals issued',
        note: 'Each return that needs a code will say which one is missing. Leave a field empty to leave it as it is.',
        submit: 'Save',
        path: '/settings',
        fields: [
          { name: 'aisheCode', label: 'AISHE code (like U-0123)', value: String(data.aisheCode ?? ''), optional: true },
          { name: 'udiseCode', label: 'UDISE+ code (11 digits)', value: String(data.udiseCode ?? ''), optional: true },
          { name: 'nirfId', label: 'NIRF id', value: String(data.nirfId ?? ''), optional: true },
          { name: 'nadOrgCode', label: 'NAD organisation code', value: String(data.nadOrgCode ?? ''), optional: true },
          { name: 'orgName', label: 'Name as the regulator has it', value: String(data.orgName ?? ''), optional: true },
          { name: 'stateCode', label: 'State (two letters)', value: String(data.stateCode ?? ''), optional: true },
        ],
      },
    ],
  },

  {
    path: '/facts',
    title: 'Statutory facts',
    menu: 'Facts',
    roles: [...ADMIN],
    async load(actor, req) {
      const q = new URL(req.url).searchParams.get('q') ?? undefined
      const rows = await listStudentFacts(actor as Actor, q)
      return {
        students: rows.map((r) => ({ ...r, state: r.recorded ? 'recorded' : 'not recorded' })),
        studentOptions: rows.map((r) => ({ value: r.id, label: `${r.name ?? r.id}${r.roll_no ? ` (${r.roll_no})` : ''}` })),
      }
    },
    sections: () => [
      { kind: 'note', text: 'Gender, religion, disability and nationality are sensitive: only the office sees them, and each time the office opens one student’s record it is logged. Corrections go through the office. For many students at once, use Import (student statutory facts).' },
      {
        kind: 'table',
        title: 'Students',
        note: 'The first 200 by name. Search by part of a name or an exact roll number with ?q=',
        rows: 'students',
        empty: 'No students.',
        columns: [
          { key: 'name', label: 'Name' },
          { key: 'roll_no', label: 'Roll no', kind: 'code' },
          { key: 'gender', label: 'Gender' },
          { key: 'religion', label: 'Religion' },
          { key: 'state', label: 'Facts', kind: 'status' },
        ],
      },
      {
        kind: 'form',
        title: 'Record a student’s facts',
        note: 'Only the fields you fill in change. Never type an Aadhaar number.',
        submit: 'Save',
        path: '/student-facts',
        fields: [{ name: 'studentId', label: 'Student', kind: 'select', options: 'studentOptions' }, ...factFields],
      },
      {
        kind: 'form',
        title: 'What became of a student',
        note: 'Higher studies, or a state or national examination qualified, for NIRF and NAAC.',
        submit: 'Record',
        path: '/progressions',
        fields: [
          { name: 'studentId', label: 'Student', kind: 'select', options: 'studentOptions' },
          { name: 'academicYear', label: 'Academic year it starts in', kind: 'number' },
          { name: 'kind', label: 'What', kind: 'select', options: [{ value: 'higher_studies', label: 'Went on to higher studies' }, { value: 'qualifying_exam', label: 'Qualified an examination' }] },
          { name: 'detail', label: 'Which (up to 200 characters)' },
        ],
      },
    ],
  },

  {
    path: '/programmes',
    title: 'Programmes and intake',
    menu: 'Programmes',
    roles: [...ADMIN],
    async load(actor) {
      const rows = await listProgrammes(actor as Actor)
      return {
        programmes: rows.map((r) => ({ ...r, named: [r.aisheLevel, r.nirfType, r.udiseGrade].filter(Boolean).join(' / ') })),
        programOptions: rows.map((r) => ({ value: r.id, label: `${r.code} - ${r.name}` })),
      }
    },
    sections: () => [
      { kind: 'note', text: 'How each programme is named on the returns, and the seats the regulator sanctioned for it. The academic year is the one that starts in the year you enter: 2025 is 2025-26.' },
      {
        kind: 'table',
        title: 'Programmes',
        rows: 'programmes',
        empty: 'No programmes.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'name', label: 'Name' },
          { key: 'level', label: 'Level' },
          { key: 'named', label: 'AISHE / NIRF / UDISE+' },
          { key: 'intakes', label: 'Sanctioned intake' },
        ],
      },
      {
        kind: 'form',
        title: 'How a programme is named',
        submit: 'Save',
        path: '/program-facts',
        fields: [
          { name: 'programId', label: 'Programme', kind: 'select', options: 'programOptions' },
          { name: 'aisheLevel', label: 'AISHE level', kind: 'select', optional: true, options: ['phd', 'mphil', 'pg', 'pg_diploma', 'ug', 'diploma', 'certificate', 'integrated'].map((v) => ({ value: v, label: v })) },
          { name: 'discipline', label: 'AISHE discipline (1 to 23)', kind: 'number', optional: true },
          { name: 'nirfType', label: 'NIRF programme type', kind: 'select', optional: true, options: ['UG3', 'UG4', 'PG1', 'PG2', 'PG3', 'PGINT'].map((v) => ({ value: v, label: v })) },
          { name: 'udiseGrade', label: 'UDISE+ class (schools)', kind: 'select', optional: true, options: ['PP3', 'PP2', 'PP1', ...Array.from({ length: 12 }, (_, i) => String(i + 1))].map((v) => ({ value: v, label: v })) },
          { name: 'udiseStream', label: 'UDISE+ stream, classes 11 and 12 (1 to 5)', kind: 'number', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Sanctioned intake',
        submit: 'Save',
        path: '/intakes',
        fields: [
          { name: 'programId', label: 'Programme', kind: 'select', options: 'programOptions' },
          { name: 'academicYear', label: 'Academic year it starts in', kind: 'number' },
          { name: 'sanctioned', label: 'Sanctioned seats', kind: 'number' },
        ],
      },
      {
        kind: 'form',
        title: 'Sanctioned teaching posts',
        submit: 'Save',
        path: '/posts',
        fields: [
          { name: 'academicYear', label: 'Academic year it starts in', kind: 'number' },
          { name: 'sanctionedTeaching', label: 'Sanctioned teaching posts', kind: 'number' },
        ],
      },
    ],
  },

  {
    path: '/me',
    title: 'My statutory details',
    menu: 'My statutory details',
    roles: ['student'],
    async load(actor) {
      const f = await studentFacts(actor as Actor, (actor as Actor).id)
      const rows = [
        ['Gender', f.gender],
        ['Religion', f.religion],
        ['Person with a disability', f.pwbd ? 'yes' : 'no'],
        ['Nationality', f.nationality],
        ['Domicile state', f.domicileState],
        ['Mother tongue', f.motherTongue],
      ].map(([what, value]) => ({ what: String(what), value: value ? String(value) : 'not recorded' }))
      return { rows }
    },
    sections: () => [
      { kind: 'note', text: 'Ask the office to correct anything here.' },
      { kind: 'table', title: 'What the office holds for statutory returns', rows: 'rows', empty: 'Nothing recorded.', columns: [{ key: 'what', label: 'What' }, { key: 'value', label: 'Value' }] },
    ],
  },
]
