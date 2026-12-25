import type { PluginPage, PluginSection } from '@campusos/module-framework'
import {
  changeableSlots,
  teacherChoices,
  weekView,
  studentConsents,
  studentOverview,
  studentProfile,
  degreeAudit,
  exitOptions,
  getTimetable,
  listCompletions,
  listCurricula,
  listOfferings,
  listGpaPolicy,
  listPrerequisites,
  listSections,
  listStructure,
  listStudentPrograms,
  listWaivers,
  type Actor,
  type StudentOverview,
} from './api'
import { promotionPage } from './promotion-page'
import { CATEGORY_LABELS, STUDENT_CATEGORIES } from './schema'

/** The student's identity and a link to each other module's page for them (see api/student-overview.ts). */
function recordHeader(o: StudentOverview | null): PluginSection[] {
  if (!o?.header) return []
  const h = o.header
  return [
    {
      kind: 'figures',
      title: h.name,
      figures: [
        ...(o.profile
          ? [
              { label: 'Roll number', value: h.rollNo ?? 'not recorded' },
              { label: 'Registration number', value: h.registrationNo ?? 'not recorded' },
            ]
          : []),
        // Without the academic record these are unknown to the viewer, not "none declared".
        ...(o.record
          ? [
              { label: 'Programme', value: h.programme ?? 'none declared' },
              { label: 'Status', value: h.status ?? 'none declared' },
              ...(h.classes.length ? [{ label: 'Class', value: h.classes.join(', ') }] : []),
            ]
          : []),
      ],
    },
    ...(o.links.length ? [{ kind: 'links' as const, title: 'Open this student in', links: o.links }] : []),
  ]
}

const REGISTRAR = ['institution_admin', 'super_admin'] as const
const EVERYONE = [
  'institution_admin',
  'super_admin',
  'hod',
  'faculty',
  'student',
] as const

const PURPOSE_LABEL: Record<string, string> = { privacy_notice: 'Privacy notice', care_self_checks: 'Counselling self-checks', apaar: 'APAAR ID', hostel_presence: 'Hostel presence (library and class status, curfew alerts)' }

const DAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

export const pages: PluginPage[] = [
  {
    path: '/',
    title: 'Timetable',
    menu: 'Timetable',
    roles: [...EVERYONE],
    async load(actor) {
      const t = await getTimetable(actor as Actor)
      return {
        termCode: t.termCode,
        entries: t.entries.map((e) => ({
          ...e,
          day: DAYS[e.dayOfWeek],
          at: `${e.startsAt.slice(0, 5)}-${e.endsAt.slice(0, 5)}`,
        })),
      }
    },
    sections: (data) => [
      {
        kind: 'note',
        text: data.termCode
          ? `Term ${data.termCode}. A student sees every cohort they belong to, electives included; a lecturer sees what they teach.`
          : 'No term is current, so there is nothing to show. Set one from Structure.',
      },
      {
        kind: 'table',
        rows: 'entries',
        empty: 'Nothing timetabled.',
        columns: [
          { key: 'day', label: 'Day' },
          { key: 'at', label: 'Time' },
          { key: 'courseCode', label: 'Course', kind: 'code' },
          { key: 'courseTitle', label: 'Title' },
          { key: 'roomCode', label: 'Room', kind: 'code' },
          { key: 'facultyName', label: 'Lecturer' },
        ],
      },
    ],
  },

  {
    path: '/week',
    title: 'This week',
    menu: 'This week',
    roles: [...EVERYONE],
    async load(actor, req) {
      const a = actor as Actor
      const w = await weekView(a, new URL(req.url).searchParams.get('date'))
      const staff = a.role !== 'student' && a.role !== 'parent'
      const [mine, teachers, structure] = staff
        ? await Promise.all([changeableSlots(a), teacherChoices(a), listStructure(a)])
        : [[], [], null]
      const shift = (days: number) => new Date(Date.parse(`${w.weekOf}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
      const DAY = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      return {
        weekOf: w.weekOf,
        staff,
        rows: w.occurrences.map((o) => ({
          ...o,
          day: `${DAY[w.days.indexOf(o.date)]} ${o.date.slice(5)}`,
          time: `${o.starts}-${o.ends}`,
          class: `${o.courseCode} ${o.section}`,
          state: o.status.replace(/_/g, ' '),
          changed: o.status !== 'as_timetabled',
        })),
        nav: [
          { label: 'Previous week', href: `/m/academic/week?date=${shift(-7)}` },
          { label: 'This week', href: '/m/academic/week' },
          { label: 'Next week', href: `/m/academic/week?date=${shift(7)}` },
        ],
        slotOptions: mine,
        teacherOptions: teachers,
        roomOptions: (structure?.rooms ?? []).map((r: { id: string; code: string }) => ({ value: r.id, label: r.code })),
        changeOptions: w.occurrences
          .filter((o) => o.changeId && o.status !== 'moved_here')
          .map((o) => ({ value: o.changeId!, label: `${o.courseCode} ${o.section}, ${o.date}: ${o.status.replace(/_/g, ' ')}` })),
      }
    },
    sections: (data) => {
      const out: PluginSection[] = [
        { kind: 'links', title: `Week of ${String(data.weekOf)}`, links: data.nav as never },
        {
          kind: 'table',
          title: 'Classes',
          note: 'As timetabled, with any class cancelled, moved or taken by a substitute marked.',
          rows: 'rows',
          empty: 'No classes this week.',
          pageSize: 80,
          columns: [
            { key: 'day', label: 'Day' },
            { key: 'time', label: 'Time' },
            { key: 'class', label: 'Class', kind: 'code' },
            { key: 'courseTitle', label: 'Title' },
            { key: 'room', label: 'Room', kind: 'code' },
            { key: 'teacher', label: 'Teacher' },
            { key: 'state', label: 'State', kind: 'status', alertWhen: 'changed' },
            { key: 'note', label: 'What changed' },
          ],
        },
      ]
      if (data.staff) {
        out.push(
          {
            kind: 'form',
            title: 'Change one class',
            note: 'For one date only; the weekly timetable stays. A move needs the new date, times and room; a substitute needs a teacher. Clashes are refused.',
            submit: 'Make the change',
            path: '/classes/change',
            fields: [
              { name: 'slotId', label: 'Class', kind: 'select', options: 'slotOptions' },
              { name: 'onDate', label: 'On', kind: 'date' },
              {
                name: 'kind',
                label: 'Change',
                kind: 'radio',
                value: 'cancelled',
                options: [
                  { value: 'cancelled', label: 'Cancel it' },
                  { value: 'rescheduled', label: 'Move it' },
                  { value: 'substitute', label: 'A substitute takes it' },
                ],
              },
              { name: 'movedOn', label: 'Moved to (date)', kind: 'date', optional: true },
              { name: 'movedStarts', label: 'From', optional: true, hint: 'HH:MM' },
              { name: 'movedEnds', label: 'To', optional: true, hint: 'HH:MM' },
              { name: 'movedRoomId', label: 'Room', kind: 'select', options: 'roomOptions', optional: true },
              { name: 'substituteId', label: 'Substitute', kind: 'select', options: 'teacherOptions', optional: true },
              { name: 'reason', label: 'Why', hint: 'Students read this.' },
            ],
          },
          {
            kind: 'form',
            title: 'Withdraw a change',
            submit: 'Withdraw',
            path: '/classes/change/withdraw',
            fields: [
              { name: 'changeId', label: 'Change', kind: 'select', options: 'changeOptions' },
              { name: 'reason', label: 'Why' },
            ],
          },
        )
      }
      return out
    },
  },
  {
    path: '/structure',
    title: 'Structure',
    menu: 'Structure',
    roles: [...REGISTRAR, 'hod'],
    async load(actor) {
      const s = await listStructure(actor as Actor)
      return {
        departments: s.departments,
        programs: s.programs,
        courses: s.courses,
        rooms: s.rooms,
        terms: s.terms,
        departmentOptions: s.departments.map((d) => ({
          value: d.id,
          label: `${d.code} - ${d.name}`,
        })),
        programOptions: s.programs.map((p) => ({ value: p.id, label: `${p.code} - ${p.name}` })),
        termOptions: s.terms.map((t) => ({ value: t.id, label: `${t.code} - ${t.name}` })),
      }
    },
    sections: () => [
      {
        kind: 'table',
        title: 'Departments',
        rows: 'departments',
        empty: 'None yet.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'name', label: 'Name' },
        ],
      },
      {
        kind: 'table',
        title: 'Programmes',
        rows: 'programs',
        empty: 'None yet.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'name', label: 'Name' },
          { key: 'level', label: 'Level' },
          { key: 'durationTerms', label: 'Terms' },
        ],
      },
      {
        kind: 'table',
        title: 'Courses',
        rows: 'courses',
        empty: 'None yet.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'title', label: 'Title' },
          { key: 'credits', label: 'Credits' },
        ],
      },
      {
        kind: 'table',
        title: 'Terms',
        rows: 'terms',
        empty: 'None yet.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'name', label: 'Name' },
          { key: 'startsOn', label: 'From', kind: 'date' },
          { key: 'endsOn', label: 'To', kind: 'date' },
          { key: 'isCurrent', label: 'Current', kind: 'bool' },
        ],
      },
      {
        kind: 'table',
        title: 'Rooms',
        rows: 'rooms',
        empty: 'None yet.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'building', label: 'Building' },
          { key: 'capacity', label: 'Capacity' },
        ],
      },
      {
        kind: 'form',
        title: 'Add a department',
        submit: 'Add',
        path: '/departments',
        roles: [...REGISTRAR],
        fields: [
          { name: 'code', label: 'Code' },
          { name: 'name', label: 'Name' },
        ],
      },
      {
        kind: 'form',
        title: 'Head of department',
        note: 'The HoD sees the records of this department’s students, and only theirs. Leave the email empty to clear it.',
        submit: 'Set head',
        path: '/departments/head',
        roles: [...REGISTRAR],
        fields: [
          { name: 'departmentId', label: 'Department', kind: 'select', options: 'departmentOptions' },
          { name: 'email', label: 'HoD’s email', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Add a programme',
        submit: 'Add',
        path: '/programs',
        roles: [...REGISTRAR],
        fields: [
          { name: 'departmentId', label: 'Department', kind: 'select', options: 'departmentOptions' },
          { name: 'code', label: 'Code' },
          { name: 'name', label: 'Name' },
          {
            name: 'level',
            label: 'Level',
            kind: 'select',
            options: [
              { value: 'school', label: 'school class' },
              { value: 'certificate', label: 'certificate' },
              { value: 'diploma', label: 'diploma' },
              { value: 'undergraduate', label: 'undergraduate' },
              { value: 'postgraduate', label: 'postgraduate' },
              { value: 'doctoral', label: 'doctoral' },
            ],
          },
          { name: 'durationTerms', label: 'Terms', kind: 'number' },
        ],
      },
      {
        kind: 'form',
        title: 'Exit award of',
        note: 'Make a programme the certificate or diploma a student may leave with after some terms of another. Leave the parent empty to clear it. An exit award cannot have exits of its own.',
        submit: 'Save',
        path: '/programs/exit',
        roles: [...REGISTRAR],
        fields: [
          { name: 'programId', label: 'Exit programme', kind: 'select', options: 'programOptions' },
          { name: 'exitOfProgramId', label: 'Exit of programme', kind: 'select', options: 'programOptions', optional: true },
          { name: 'exitAfterTerms', label: 'After terms', kind: 'number', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Add a course',
        submit: 'Add',
        path: '/courses',
        roles: [...REGISTRAR],
        fields: [
          { name: 'departmentId', label: 'Department', kind: 'select', options: 'departmentOptions' },
          { name: 'code', label: 'Code' },
          { name: 'title', label: 'Title' },
          { name: 'credits', label: 'Credits', kind: 'number' },
        ],
      },
      {
        kind: 'form',
        title: 'Add a term',
        submit: 'Add',
        path: '/terms',
        roles: [...REGISTRAR],
        fields: [
          { name: 'code', label: 'Code' },
          { name: 'name', label: 'Name' },
          {
            name: 'kind',
            label: 'Kind',
            kind: 'select',
            options: [
              { value: 'regular', label: 'regular' },
              { value: 'summer', label: 'summer' },
              { value: 'winter', label: 'winter' },
            ],
          },
          { name: 'startsOn', label: 'From', kind: 'date' },
          { name: 'endsOn', label: 'To', kind: 'date' },
        ],
      },
      {
        kind: 'form',
        title: "Set a term's calendar",
        note:
          'Registration and drop dates, which is what enrollment and any refund ' +
          'are keyed to. A window left empty is closed, not open.',
        submit: 'Set dates',
        path: '/terms/calendar',
        roles: [...REGISTRAR],
        fields: [
          { name: 'termId', label: 'Term', kind: 'select', options: 'termOptions' },
          { name: 'registrationOpensOn', label: 'Registration opens', kind: 'date', optional: true },
          { name: 'registrationClosesOn', label: 'Registration closes', kind: 'date', optional: true },
          { name: 'addDropEndsOn', label: 'Add/drop ends', kind: 'date', optional: true },
          { name: 'withdrawEndsOn', label: 'Withdrawal ends', kind: 'date', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Set the current term',
        note: 'At most one is current, and the database is what enforces that.',
        submit: 'Set current',
        path: '/terms/current',
        roles: [...REGISTRAR],
        fields: [{ name: 'termId', label: 'Term', kind: 'select', options: 'termOptions' }],
      },
      {
        kind: 'form',
        title: 'Add a room',
        submit: 'Add',
        path: '/rooms',
        roles: [...REGISTRAR],
        fields: [
          { name: 'code', label: 'Code' },
          { name: 'building', label: 'Building', optional: true },
          { name: 'capacity', label: 'Capacity', kind: 'number', optional: true },
        ],
      },
    ],
  },

  {
    path: '/cohorts',
    title: 'Cohorts',
    menu: 'Cohorts',
    roles: [...REGISTRAR, 'hod'],
    async load(actor) {
      const a = actor as Actor
      const [sections, offerings, structure] = await Promise.all([
        listSections(a),
        listOfferings(a),
        listStructure(a),
      ])
      return {
        sections,
        offerings,
        sectionOptions: sections.map((s) => ({
          value: s.id,
          label: `${s.programCode} ${s.label} (${s.admissionYear})`,
        })),
        programOptions: structure.programs.map((p) => ({
          value: p.id,
          label: `${p.code} - ${p.name}`,
        })),
        courseOptions: structure.courses.map((c) => ({
          value: c.id,
          label: `${c.code} - ${c.title}`,
        })),
        termOptions: structure.terms.map((t) => ({ value: t.id, label: t.code })),
        roomOptions: structure.rooms.map((r) => ({ value: r.id, label: r.code })),
      }
    },
    sections: () => [
      {
        kind: 'note',
        text:
          'A section is a cohort — a programme, an admission year and a label — ' +
          'not a course offering. Membership is many-to-many, because electives ' +
          'put a student in more than one.',
      },
      {
        kind: 'table',
        title: 'Cohorts',
        rows: 'sections',
        empty: 'None yet.',
        columns: [
          { key: 'programCode', label: 'Programme', kind: 'code' },
          { key: 'label', label: 'Section' },
          { key: 'admissionYear', label: 'Year' },
          { key: 'members', label: 'Students' },
        ],
      },
      {
        kind: 'table',
        title: 'Offerings',
        rows: 'offerings',
        empty: 'None yet.',
        columns: [
          { key: 'courseCode', label: 'Course', kind: 'code' },
          { key: 'sectionLabel', label: 'Section' },
          { key: 'termCode', label: 'Term', kind: 'code' },
          { key: 'facultyName', label: 'Lecturer' },
        ],
      },
      {
        kind: 'form',
        title: 'Add a cohort',
        submit: 'Add',
        path: '/sections',
        roles: [...REGISTRAR],
        fields: [
          { name: 'programId', label: 'Programme', kind: 'select', options: 'programOptions' },
          { name: 'label', label: 'Label', hint: 'e.g. a, b' },
          { name: 'admissionYear', label: 'Admission year', kind: 'number', hint: 'For a school class, the year the session starts (2026 for 2026-27).' },
        ],
      },
      {
        kind: 'form',
        title: 'Class teacher',
        note: 'Sees the contact details and records of this cohort’s students. Leave the email empty to clear it.',
        submit: 'Set class teacher',
        path: '/sections/class-teacher',
        roles: [...REGISTRAR],
        fields: [
          { name: 'sectionId', label: 'Cohort', kind: 'select', options: 'sectionOptions' },
          { name: 'email', label: 'Teacher’s email', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Enrol a student',
        submit: 'Enrol',
        path: '/sections/members',
        roles: [...REGISTRAR],
        fields: [
          { name: 'sectionId', label: 'Cohort', kind: 'select', options: 'sectionOptions' },
          { name: 'userId', label: 'Student', hint: 'Search by roll number, registration number or name.', lookup: { path: '/record-search' } },
        ],
      },
      {
        kind: 'form',
        title: 'Offer a course',
        note: 'An offering is what attendance, exams and marks all attach to.',
        submit: 'Offer',
        path: '/offerings',
        roles: [...REGISTRAR],
        fields: [
          { name: 'termId', label: 'Term', kind: 'select', options: 'termOptions' },
          { name: 'courseId', label: 'Course', kind: 'select', options: 'courseOptions' },
          { name: 'sectionId', label: 'Cohort', kind: 'select', options: 'sectionOptions' },
          { name: 'facultyUserId', label: 'Lecturer' },
        ],
      },
      {
        kind: 'form',
        title: 'Timetable a slot',
        note:
          'A room cannot host two overlapping slots and a lecturer cannot be in ' +
          'two places at once. Postgres refuses both, not this form.',
        submit: 'Add slot',
        path: '/slots',
        roles: [...REGISTRAR],
        fields: [
          { name: 'offeringId', label: 'Offering' },
          { name: 'roomId', label: 'Room', kind: 'select', options: 'roomOptions' },
          {
            name: 'dayOfWeek',
            label: 'Day',
            kind: 'select',
            options: DAYS.slice(1).map((d, i) => ({ value: String(i + 1), label: d })),
          },
          { name: 'startsAt', label: 'From', hint: 'HH:MM' },
          { name: 'endsAt', label: 'To', hint: 'HH:MM' },
        ],
      },
    ],
  },

  {
    path: '/curriculum',
    title: 'Curriculum',
    menu: 'Curriculum',
    roles: [...REGISTRAR, 'hod'],
    async load(actor) {
      const a = actor as Actor
      const registrar = a.role === 'institution_admin' || a.role === 'super_admin'
      const [structure, curricula, chains, waivers, gpaRules] = await Promise.all([
        listStructure(a),
        listCurricula(a),
        listPrerequisites(a),
        registrar ? listWaivers(a) : Promise.resolve([]),
        registrar ? listGpaPolicy(a) : Promise.resolve([]),
      ])

      return {
        curricula: curricula.map((c) => ({
          ...c,
          programme: `${c.programCode} - ${c.programName}`,
          requirementCount: c.requirements.length,
        })),
        requirements: curricula.flatMap((c) =>
          c.requirements.map((r) => ({
            ...r,
            curriculum: `${c.programCode} ${c.catalogYear}`,
            asks: r.minCredits > 0 ? `${r.minCredits} credits` : `${r.minCourses} courses`,
          })),
        ),
        chains: chains.map((p) => ({
          ...p,
          needs: p.minGradePoints ? `${p.requiresCode} at ${p.minGradePoints}+` : p.requiresCode,
        })),
        waivers: waivers.map((w) => ({
          ...w,
          scope: w.requiresCode ?? 'every prerequisite',
        })),
        gpaRules: gpaRules.map((r) => ({
          ...r,
          failedCredits: r.failedCredits === 'zero' ? 'Counted at zero points' : 'Left out',
          repeats: ({ latest: 'Latest attempt', best: 'Best attempt', all: 'Every attempt' } as Record<string, string>)[r.repeats] ?? r.repeats,
        })),
        programOptions: structure.programs.map((p) => ({
          value: p.id,
          label: `${p.code} - ${p.name}`,
        })),
        courseOptions: structure.courses.map((c) => ({
          value: c.id,
          label: `${c.code} - ${c.title}`,
        })),
        curriculumOptions: curricula.map((c) => ({
          value: c.id,
          label: `${c.programCode} ${c.catalogYear}`,
        })),
      }
    },
    sections: () => [
      {
        kind: 'note',
        text: 'A curriculum belongs to a catalogue year, and a student is held to the one in force when they declared. Editing next year’s rules therefore never moves the goalposts for this year’s students.',
      },
      {
        kind: 'table',
        title: 'Curricula',
        rows: 'curricula',
        empty: 'None yet.',
        columns: [
          { key: 'programme', label: 'Programme' },
          { key: 'catalogYear', label: 'Catalogue' },
          { key: 'totalCredits', label: 'Credits' },
          { key: 'requirementCount', label: 'Requirements' },
          { key: 'isActive', label: 'Active', kind: 'bool' },
        ],
      },
      {
        kind: 'table',
        title: 'Requirements',
        rows: 'requirements',
        empty: 'None yet.',
        columns: [
          { key: 'curriculum', label: 'Curriculum' },
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'title', label: 'Title' },
          { key: 'kind', label: 'Kind' },
          { key: 'asks', label: 'Asks for' },
        ],
      },
      {
        kind: 'table',
        title: 'Prerequisites',
        note: 'The chain cannot close a loop; the database refuses the edge that would.',
        rows: 'chains',
        empty: 'No course requires another yet.',
        columns: [
          { key: 'courseCode', label: 'Course', kind: 'code' },
          { key: 'kind', label: 'Kind' },
          { key: 'needs', label: 'Needs' },
          { key: 'requiresTitle', label: 'Which is' },
        ],
      },
      {
        kind: 'table',
        title: 'Overrides on file',
        note: 'Who was let in, to what, and why.',
        rows: 'waivers',
        empty: 'None. Every student met the chain as written.',
        columns: [
          { key: 'studentName', label: 'Student' },
          { key: 'courseCode', label: 'For', kind: 'code' },
          { key: 'scope', label: 'Waived' },
          { key: 'reason', label: 'Reason' },
          { key: 'createdAt', label: 'When', kind: 'date' },
        ],
      },
      {
        kind: 'table',
        title: 'GPA rules',
        rows: 'gpaRules',
        empty: 'None set: failed courses count at zero points and the latest attempt of a repeated course counts.',
        roles: [...REGISTRAR],
        columns: [
          { key: 'effectiveFrom', label: 'From', kind: 'date' },
          { key: 'failedCredits', label: 'Failed courses' },
          { key: 'repeats', label: 'Repeated courses' },
        ],
      },
      {
        kind: 'form',
        title: 'Set a GPA rule',
        note: 'Applies to terms starting on or after the date. Past terms keep the rule they were published under.',
        submit: 'Set',
        path: '/gpa-policy',
        roles: [...REGISTRAR],
        fields: [
          { name: 'effectiveFrom', label: 'From', kind: 'date' },
          {
            name: 'failedCredits',
            label: 'Failed courses',
            kind: 'select',
            options: [
              { value: 'zero', label: 'Count their credits at zero points' },
              { value: 'exclude', label: 'Leave them out' },
            ],
          },
          {
            name: 'repeats',
            label: 'Repeated courses',
            kind: 'select',
            options: [
              { value: 'latest', label: 'Latest attempt' },
              { value: 'best', label: 'Best attempt' },
              { value: 'all', label: 'Every attempt' },
            ],
          },
        ],
      },
      {
        kind: 'form',
        title: 'Add a curriculum',
        submit: 'Add',
        path: '/curricula',
        roles: [...REGISTRAR],
        fields: [
          { name: 'programId', label: 'Programme', kind: 'select', options: 'programOptions' },
          { name: 'catalogYear', label: 'Catalogue year', kind: 'number' },
          { name: 'totalCredits', label: 'Credits for the award', kind: 'number' },
        ],
      },
      {
        kind: 'form',
        title: 'Add a requirement',
        note: 'An open requirement takes any course that counts, so it needs no course named.',
        submit: 'Add',
        path: '/requirements',
        roles: [...REGISTRAR],
        fields: [
          {
            name: 'curriculumId',
            label: 'Curriculum',
            kind: 'select',
            options: 'curriculumOptions',
          },
          { name: 'code', label: 'Code' },
          { name: 'title', label: 'Title' },
          {
            name: 'kind',
            label: 'Kind',
            kind: 'select',
            options: [
              { value: 'core', label: 'core - all of these' },
              { value: 'elective', label: 'elective - enough of these' },
              { value: 'open', label: 'open - anything that counts' },
            ],
          },
          { name: 'minCredits', label: 'Credits', kind: 'number', optional: true },
          { name: 'minCourses', label: 'Courses', kind: 'number', optional: true },
          {
            name: 'courseIds',
            label: 'Course',
            kind: 'select',
            options: 'courseOptions',
            optional: true,
            hint: 'One at a time; add the requirement again to widen the pool.',
          },
        ],
      },
      {
        kind: 'form',
        title: 'Require one course before another',
        submit: 'Add',
        path: '/prerequisites',
        roles: [...REGISTRAR],
        fields: [
          { name: 'courseId', label: 'Course', kind: 'select', options: 'courseOptions' },
          {
            name: 'requiresCourseId',
            label: 'Requires',
            kind: 'select',
            options: 'courseOptions',
          },
          {
            name: 'kind',
            label: 'Kind',
            kind: 'select',
            options: [
              { value: 'prerequisite', label: 'prerequisite - before' },
              { value: 'corequisite', label: 'corequisite - before or alongside' },
            ],
          },
          {
            name: 'minGradePoints',
            label: 'Minimum grade points',
            kind: 'number',
            optional: true,
            hint: 'Leave empty when a pass is enough.',
          },
        ],
      },
      {
        kind: 'form',
        title: 'Two courses, one course',
        note: 'Cross-listing and transfer equivalence are the same statement, and it reads in both directions.',
        submit: 'Record',
        path: '/equivalences',
        roles: [...REGISTRAR],
        fields: [
          { name: 'courseId', label: 'Course', kind: 'select', options: 'courseOptions' },
          {
            name: 'equivalentCourseId',
            label: 'Is the same as',
            kind: 'select',
            options: 'courseOptions',
          },
          { name: 'note', label: 'Note', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Excuse a student from a prerequisite',
        note: 'Leave the prerequisite empty to waive all of them. The reason is on the record.',
        submit: 'Waive',
        path: '/prerequisites/waivers',
        roles: [...REGISTRAR],
        fields: [
          { name: 'studentId', label: 'Student id' },
          { name: 'courseId', label: 'For course', kind: 'select', options: 'courseOptions' },
          {
            name: 'requiresCourseId',
            label: 'Prerequisite',
            kind: 'select',
            options: 'courseOptions',
            optional: true,
          },
          { name: 'reason', label: 'Reason', kind: 'textarea', rows: 2 },
        ],
      },
    ],
  },

  {
    path: '/record',
    title: 'Record',
    menu: 'Record',
    roles: [...EVERYONE],
    async load(actor, req) {
      const a = actor as Actor
      const asked = new URL(req.url).searchParams.get('studentId')
      const registrar = a.role === 'institution_admin' || a.role === 'super_admin'
      const studentId = registrar || a.role === 'hod' || a.role === 'faculty' ? (asked ?? a.id) : a.id

      const [programmes, completions, structure, curricula] = await Promise.all([
        listStudentPrograms(a, { studentId }),
        listCompletions(a, { studentId }),
        registrar ? listStructure(a) : Promise.resolve(null),
        registrar ? listCurricula(a) : Promise.resolve([]),
      ])

      // Null when nothing has been declared, or when the declaration named no
      // catalogue: there is then nothing to audit against, and saying so beats
      // an audit of zero requirements that reads like a finished degree.
      const outstanding = programmes.some((p) => p.status === 'active')
        ? await degreeAudit(a, { studentId }).catch(() => null)
        : null

      // What each live declaration could be left for, so the office sees the exits beside the audit (P3-01b).
      const exits = registrar
        ? (
            await Promise.all(
              programmes
                .filter((p) => p.status === 'active')
                .map(async (p) =>
                  (await exitOptions(a, { studentProgramId: p.id }).catch(() => [])).map((o) => ({
                    ...o,
                    studentProgramId: p.id,
                    parent: p.programCode,
                    exit: `${o.code} - ${o.name}`,
                    ready: o.complete ? 'yes' : `short of ${o.shortOf.join(', ')}`,
                  })),
                ),
            )
          ).flat()
        : []

      const passed = completions.filter((c) => c.passed)
      const profile = await studentProfile(a, studentId).catch(() => null)
      const consents = await studentConsents(a, studentId).catch(() => null)
      // Null when the viewer has no relation to the student at all. The profile is passed in so it is read once.
      const overview = await studentOverview(a, studentId, profile).catch(() => null)
      return {
        overview,
        studentId,
        mine: studentId === a.id,
        registrar,
        profile,
        profileRows: profile
          ? [
              { what: 'Roll number', value: profile.rollNo ?? 'not recorded' },
              { what: 'Registration number', value: profile.registrationNo ?? 'not recorded' },
              { what: 'Phone', value: profile.phone ?? 'not recorded' },
              { what: 'Address', value: profile.address ?? 'not recorded' },
              { what: 'Emergency contact', value: profile.emergencyContact ?? 'not recorded' },
              { what: 'House', value: profile.house ?? 'not recorded' },
              { what: 'Date of birth', value: profile.dateOfBirth ?? 'not recorded' },
              { what: 'APAAR ID (as given; not verified with APAAR)', value: profile.apaarId ?? 'not recorded' },
              { what: 'Category', value: profile.category ? CATEGORY_LABELS[profile.category] : 'not recorded' },
            ]
          : [],
        consentRows: (consents ?? []).map((c) => ({
          purpose: PURPOSE_LABEL[c.purpose] ?? c.purpose,
          decision: c.decision,
          basis: c.basis ? c.basis.replace(/_/g, ' ') : '',
          on: c.recordedAt ? c.recordedAt.toISOString().slice(0, 10) : '',
        })),
        showConsents: consents !== null,
        cgpa: outstanding?.cgpa === null || outstanding === null ? '--' : String(outstanding.cgpa),
        creditsRemaining:
          outstanding?.creditsRemaining === null || outstanding === null
            ? '--'
            : String(outstanding.creditsRemaining),
        degreeNote:
          outstanding === null
            ? null
            : outstanding.note
              ? outstanding.note
              : outstanding.complete
                ? `Every requirement of ${outstanding.programCode} is satisfied.`
                : `Reading ${outstanding.programCode} against the ${String(outstanding.catalogYear ?? '')} catalogue.`,
        requirements: (outstanding?.requirements ?? []).map((r) => ({
          ...r,
          asks: r.minCredits > 0 ? `${r.minCredits} credits` : `${r.minCourses} courses`,
          has: r.minCredits > 0 ? String(r.creditsEarned) : String(r.coursesPassed),
          short: r.outstanding.map((o) => o.courseCode).join(', '),
        })),
        overrides: outstanding?.overrides ?? [],
        exits,
        declarationOptions: programmes
          .filter((p) => p.status === 'active')
          .map((p) => ({ value: p.id, label: `${p.programCode} - ${p.programName}` })),
        reentryOptions: programmes
          .filter((p) => p.status === 'completed')
          .map((p) => ({ value: p.id, label: `${p.programCode} - ${p.programName} (${p.declaredOn})` })),
        exitProgramOptions: exits.map((o) => ({ value: o.programId, label: `${o.code} - ${o.name}` })),
        programmes: programmes.map((p) => ({
          ...p,
          programme: `${p.programCode} - ${p.programName}`,
          lead: p.isPrimary ? 'yes' : '',
        })),
        completions: completions.map((c) => ({
          ...c,
          grade: c.gradeLabel ?? (c.gradePoints ? String(c.gradePoints) : ''),
          where: c.source === 'transfer' ? 'transferred' : 'here',
        })),
        creditsEarned: String(passed.reduce((n, c) => n + c.credits, 0)),
        coursesPassed: String(passed.length),
        transferred: String(passed.filter((c) => c.source === 'transfer').length),
        programOptions: (structure?.programs ?? []).map((p) => ({
          value: p.id,
          label: `${p.code} - ${p.name}`,
        })),
        courseOptions: (structure?.courses ?? []).map((c) => ({
          value: c.id,
          label: `${c.code} - ${c.title}`,
        })),
        termOptions: (structure?.terms ?? []).map((t) => ({
          value: t.id,
          label: `${t.code} - ${t.name}`,
        })),
        curriculumOptions: curricula.map((c) => ({
          value: c.id,
          label: `${c.programCode} ${c.catalogYear}`,
        })),
      }
    },
    sections: (data) => [
      ...recordHeader(data.overview as StudentOverview | null),
      {
        kind: 'note',
        text: data.mine
          ? 'What you are reading for, and what you have passed. Transfer credit sits here too, which is why the prerequisite check finds it.'
          : 'A student can read for more than one degree at once; the one marked as leading is the one a transcript opens with.',
      },
      {
        kind: 'figures',
        figures: [
          { label: 'Credits earned', value: String(data.creditsEarned) },
          { label: 'Still to earn', value: String(data.creditsRemaining) },
          { label: 'Cumulative average', value: String(data.cgpa) },
          { label: 'Courses passed', value: String(data.coursesPassed) },
          { label: 'Transferred in', value: String(data.transferred) },
        ],
      },
      ...(data.degreeNote
        ? [{ kind: 'note' as const, text: String(data.degreeNote) }]
        : []),
      ...(data.profile
        ? [
            {
              kind: 'table' as const,
              title: 'Contact and address',
              note: data.mine
                ? 'Printed on your admit card and confirmed when you enrol for examinations. If anything is wrong, tell the office: it is kept there.'
                : 'Kept by the office. The student confirms it when enrolling for examinations.',
              rows: 'profileRows',
              columns: [
                { key: 'what', label: 'Detail' },
                { key: 'value', label: 'On record' },
              ],
            },
          ]
        : []),
      ...(data.registrar && data.profile
        ? [
            {
              kind: 'form' as const,
              title: 'Change contact and address',
              submit: 'Save',
              path: '/profile',
              fields: [
                { name: 'studentId', label: '', kind: 'hidden' as const, value: String(data.studentId) },
                { name: 'rollNo', label: 'Roll number', optional: true, value: (data.profile as { rollNo: string | null }).rollNo ?? '' },
                {
                  name: 'registrationNo',
                  label: 'Registration number',
                  optional: true,
                  value: (data.profile as { registrationNo: string | null }).registrationNo ?? '',
                },
                { name: 'phone', label: 'Phone', optional: true, value: (data.profile as { phone: string | null }).phone ?? '' },
                { name: 'addressLine', label: 'Address', optional: true, value: (data.profile as { addressLine: string | null }).addressLine ?? '' },
                { name: 'city', label: 'City', optional: true, value: (data.profile as { city: string | null }).city ?? '' },
                { name: 'state', label: 'State', optional: true, value: (data.profile as { state: string | null }).state ?? '' },
                { name: 'postalCode', label: 'PIN code', optional: true, value: (data.profile as { postalCode: string | null }).postalCode ?? '' },
                {
                  name: 'emergencyContact',
                  label: 'Emergency contact',
                  optional: true,
                  value: (data.profile as { emergencyContact: string | null }).emergencyContact ?? '',
                },
                { name: 'house', label: 'House', optional: true, value: (data.profile as { house: string | null }).house ?? '' },
                { name: 'dateOfBirth', label: 'Date of birth (YYYY-MM-DD)', optional: true, value: (data.profile as { dateOfBirth: string | null }).dateOfBirth ?? '' },
                { name: 'apaarId', label: 'APAAR ID (12 digits, as given)', optional: true, value: (data.profile as { apaarId: string | null }).apaarId ?? '' },
                {
                  name: 'category',
                  label: 'Category',
                  kind: 'select' as const,
                  optional: true,
                  options: STUDENT_CATEGORIES.map((v) => ({ value: v, label: CATEGORY_LABELS[v] })),
                  value: (data.profile as { category: string | null }).category ?? '',
                },
              ],
            },
          ]
        : []),
      ...(data.showConsents
        ? [
            {
              kind: 'table' as const,
              title: 'Consents',
              note: 'A parent or guardian gives these for a student under 18; the student does once they are 18.',
              rows: 'consentRows',
              columns: [
                { key: 'purpose', label: 'For' },
                { key: 'decision', label: 'Decision' },
                { key: 'basis', label: 'Recorded as' },
                { key: 'on', label: 'On' },
              ],
            },
          ]
        : []),
      ...(data.registrar
        ? [
            {
              kind: 'form' as const,
              title: 'Record a choice from a form',
              submit: 'Record',
              path: '/consents',
              fields: [
                { name: 'studentId', label: '', kind: 'hidden' as const, value: String(data.studentId) },
                {
                  name: 'purpose',
                  label: 'For',
                  kind: 'radio' as const,
                  value: 'apaar',
                  options: Object.entries(PURPOSE_LABEL).map(([value, label]) => ({ value, label })),
                },
                {
                  name: 'decision',
                  label: 'Decision',
                  kind: 'radio' as const,
                  value: 'given',
                  options: [
                    { value: 'given', label: 'Given' },
                    { value: 'refused', label: 'Refused' },
                    { value: 'withdrawn', label: 'Withdrawn' },
                  ],
                },
                { name: 'note', label: 'Which form or letter', hint: 'for example its reference' },
              ],
            },
          ]
        : []),
      {
        kind: 'table',
        title: 'Degree requirements',
        note: 'Each passed course is spent once: named requirements are filled before pools, and pools before anything that counts.',
        rows: 'requirements',
        empty: 'Nothing to audit against yet.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'title', label: 'Requirement' },
          { key: 'asks', label: 'Asks for' },
          { key: 'has', label: 'Has' },
          { key: 'satisfied', label: 'Met', kind: 'bool' },
          { key: 'short', label: 'Still needed' },
        ],
      },
      {
        kind: 'table',
        title: 'Exceptions on the way here',
        rows: 'overrides',
        empty: 'None. Every course was taken on the chain as written.',
        columns: [
          { key: 'courseCode', label: 'Course', kind: 'code' },
          { key: 'reason', label: 'Reason' },
        ],
      },
      {
        kind: 'table',
        title: 'Programmes',
        rows: 'programmes',
        empty: 'Nothing declared.',
        columns: [
          { key: 'programme', label: 'Programme' },
          { key: 'status', label: 'Status', kind: 'status' },
          { key: 'lead', label: 'Leads' },
          { key: 'declaredOn', label: 'Declared', kind: 'date' },
          { key: 'endedOn', label: 'Ended', kind: 'date' },
        ],
      },
      {
        kind: 'table',
        title: 'Courses completed',
        rows: 'completions',
        empty: 'Nothing on the record yet.',
        columns: [
          { key: 'courseCode', label: 'Course', kind: 'code' },
          { key: 'courseTitle', label: 'Title' },
          { key: 'credits', label: 'Credits' },
          { key: 'grade', label: 'Grade' },
          { key: 'passed', label: 'Passed', kind: 'bool' },
          { key: 'where', label: 'Earned' },
        ],
      },
      ...(data.registrar && (data.exits as unknown[]).length
        ? [
            {
              kind: 'table' as const,
              title: 'Exit with an award',
              note: 'A student who has met an exit curriculum may leave with that certificate or diploma. Leaving withdraws the programme they are reading; the certificate is then issued through Ceremonies, behind its usual clearance.',
              rows: 'exits',
              empty: 'No exit awards.',
              columns: [
                { key: 'parent', label: 'Reading', kind: 'code' as const },
                { key: 'exit', label: 'Exit award' },
                { key: 'exitAfterTerms', label: 'After terms' },
                { key: 'ready', label: 'Met' },
              ],
            },
            {
              kind: 'form' as const,
              title: 'Leave with an exit award',
              submit: 'Exit',
              path: '/exits',
              roles: [...REGISTRAR],
              fields: [
                { name: 'studentProgramId', label: 'Programme being left', kind: 'select' as const, options: 'declarationOptions' },
                { name: 'exitProgramId', label: 'Exit award', kind: 'select' as const, options: 'exitProgramOptions' },
                { name: 'endedOn', label: 'On', kind: 'date' as const, optional: true },
                { name: 'reason', label: 'Reason (10 to 300 characters)' },
              ],
            },
          ]
        : []),
      ...(data.registrar && (data.reentryOptions as unknown[]).length
        ? [
            {
              kind: 'form' as const,
              title: 'Re-enter after an exit award',
              note: 'Returns the student to the programme the award was taken from, within seven years of first reading it. Every credit already earned counts again; the award stays.',
              submit: 'Re-enter',
              path: '/reentries',
              roles: [...REGISTRAR],
              fields: [
                { name: 'exitStudentProgramId', label: 'Exit award taken', kind: 'select' as const, options: 'reentryOptions' },
                { name: 'reason', label: 'Reason (10 to 300 characters)' },
              ],
            },
          ]
        : []),
      {
        kind: 'form',
        title: 'Declare a programme',
        submit: 'Declare',
        path: '/students/programs',
        roles: [...REGISTRAR],
        fields: [
          { name: 'studentId', label: 'Student id', value: String(data.studentId) },
          { name: 'programId', label: 'Programme', kind: 'select', options: 'programOptions' },
          {
            name: 'curriculumId',
            label: 'Catalogue',
            kind: 'select',
            options: 'curriculumOptions',
            optional: true,
          },
          { name: 'isPrimary', label: 'This one leads', kind: 'checkbox', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Record a completed course',
        note: 'Leave the term empty for transfer credit, and say where it came from in the note.',
        submit: 'Record',
        path: '/completions',
        roles: [...REGISTRAR],
        fields: [
          { name: 'studentId', label: 'Student id', value: String(data.studentId) },
          { name: 'courseId', label: 'Course', kind: 'select', options: 'courseOptions' },
          {
            name: 'termId',
            label: 'Term',
            kind: 'select',
            options: 'termOptions',
            optional: true,
          },
          {
            name: 'source',
            label: 'Earned',
            kind: 'select',
            options: [
              { value: 'internal', label: 'here' },
              { value: 'transfer', label: 'transferred in' },
            ],
          },
          { name: 'credits', label: 'Credits', kind: 'number', optional: true },
          { name: 'gradePoints', label: 'Grade points', kind: 'number', optional: true },
          { name: 'gradeLabel', label: 'Grade', optional: true },
          { name: 'note', label: 'Note', optional: true },
        ],
      },
    ],
  },
  promotionPage,
]
