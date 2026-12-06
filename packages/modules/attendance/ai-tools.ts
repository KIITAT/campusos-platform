import type { Cell, Projection, Projector, ToolDef } from '@campusos/module-framework/ai-tools'

/**
 * The attendance tools of the on-premises assistant (P2-25a1): the institution's
 * rule, and the asking student's own summary and mark counts. The two self tools
 * take no student argument: the source defaults to the verified actor, and the
 * host never passes one. Session ids, teachers and scan times never leave the
 * source (the projection is a positive list).
 */

const READERS = ['institution_admin', 'super_admin', 'hod', 'faculty', 'student'] as const

export const aiTools: readonly ToolDef[] = [
  {
    id: 'attendance_rules', module: 'attendance', paths: ['/rules'], roles: READERS, scope: 'institution',
    description: 'The attendance rule: minimum percentage, whether excused absences count, and the time zone.',
    params: {}, required: [],
    columns: [
      { key: 'minimumPercent', label: 'Minimum attendance', unit: 'percent' },
      { key: 'excusedCounts', label: 'Excused counts', unit: 'boolean' },
      { key: 'timeZone', label: 'Time zone', unit: 'text' },
    ],
    operations: ['rows'], categories: ['attendance'],
    keywords: ['attendance', 'minimum', 'rule', 'rules', 'excused', 'shortage', 'required percentage', 'time zone'],
  },
  {
    id: 'attendance_summary', module: 'attendance', paths: ['/summary'], roles: ['student'], scope: 'self',
    description: 'Your own attendance by course: classes held, present, absent and percentage. Optionally one course or term.',
    params: { courseCode: 'code', termCode: 'code' }, required: [],
    columns: [
      { key: 'term', label: 'Term', unit: 'text' },
      { key: 'courseCode', label: 'Course', unit: 'text' },
      { key: 'held', label: 'Held', unit: 'count' },
      { key: 'present', label: 'Present', unit: 'count' },
      { key: 'absent', label: 'Absent', unit: 'count' },
      { key: 'percent', label: 'Attendance', unit: 'percent' },
    ],
    operations: ['rows'], categories: ['attendance'],
    keywords: ['my attendance', 'attendance', 'present', 'absent', 'held', 'classes', 'percentage', 'short'],
  },
  {
    id: 'attendance_marks', module: 'attendance', paths: ['/me'], roles: ['student'], scope: 'self',
    description: 'How many attendance marks you have, counted by course. No dates or session details.',
    params: { courseCode: 'code' }, required: [],
    columns: [
      { key: 'courseCode', label: 'Course', unit: 'text' },
      { key: 'marks', label: 'Marks', unit: 'count' },
    ],
    operations: ['rows', 'sum'], categories: ['attendance'],
    keywords: ['marks', 'marked', 'my marks', 'count', 'attended', 'scans', 'sessions attended'],
  },
]

const shape = (): never => { throw new Error('unexpected shape from the source route') }
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : shape())
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : shape())
const int = (v: unknown): number => (Number.isSafeInteger(v) ? (v as number) : shape())
const str = (v: unknown): string => (typeof v === 'string' ? v : shape())
const norm = (s: unknown) => String(s).normalize('NFC').trim().toLowerCase()

export const projectors: Record<string, Projector> = {
  attendance_rules(raw): Projection {
    const r = obj(raw)
    if (typeof r.excusedCounts !== 'boolean') shape()
    return { rows: [[int(r.minimumPercent), r.excusedCounts as boolean, str(r.timeZone)]], complete: true, total: 1 }
  },

  attendance_summary(raw, args): Projection {
    const rows = arr(raw)
      .filter((r) => (args.courseCode === undefined || norm(r.courseCode) === norm(args.courseCode)) && (args.termCode === undefined || norm(r.term) === norm(args.termCode)))
      // The source's denominator and percentage are kept as they are.
      .map((r): Cell[] => [str(r.term), str(r.courseCode), int(r.held), int(r.present), int(r.absent), r.percent == null ? null : Number(r.percent)])
    return { rows, complete: true, total: rows.length }
  },

  attendance_marks(raw, args): Projection {
    const by = new Map<string, number>()
    for (const r of arr(raw)) {
      const code = str(r.courseCode)
      if (args.courseCode === undefined || norm(code) === norm(args.courseCode)) by.set(code, (by.get(code) ?? 0) + 1)
    }
    const rows = [...by].sort(([a], [b]) => (a < b ? -1 : 1)).map(([code, n]): Cell[] => [code, n])
    return { rows, complete: true, total: rows.length }
  },
}
