import type { Cell, Projection, Projector, ToolDef } from '@campusos/module-framework/ai-tools'

/**
 * The academic tools of the on-premises assistant (P2-25a1): the terms, a
 * programme's curriculum and a course's prerequisite edges. Codes and numbers
 * only: no row id, no title, no waiver, no person. The host reads the route as
 * the asking user and hands the result to these pure functions.
 */

const ADMIN_HOD = ['institution_admin', 'super_admin', 'hod'] as const
const TERM_READERS = ['institution_admin', 'super_admin', 'hod', 'faculty', 'student'] as const

export const aiTools: readonly ToolDef[] = [
  {
    id: 'academic_terms', module: 'academic', paths: ['/years'], roles: TERM_READERS, scope: 'institution',
    description: 'The terms of the institution by name, and which one is current. Pass current=true for the current term only.',
    params: { current: 'code' }, required: [],
    columns: [
      { key: 'code', label: 'Code', unit: 'text' },
      { key: 'label', label: 'Term', unit: 'text' },
      { key: 'current', label: 'Current', unit: 'boolean' },
    ],
    operations: ['rows', 'count'], categories: ['academic'],
    keywords: ['term', 'terms', 'semester', 'current term', 'academic year', 'session'],
  },
  {
    id: 'academic_curriculum', module: 'academic', paths: ['/curricula'], roles: ADMIN_HOD, scope: 'institution',
    description: 'A programme curriculum for a catalogue year: total credits and each requirement with its kind and minimum credits.',
    params: { programCode: 'code', catalogYear: 'year' }, required: ['programCode', 'catalogYear'],
    columns: [
      { key: 'programCode', label: 'Programme', unit: 'text' },
      { key: 'catalogYear', label: 'Catalogue year', unit: 'text' },
      { key: 'totalCredits', label: 'Total credits', unit: 'count' },
      { key: 'code', label: 'Requirement', unit: 'text' },
      { key: 'kind', label: 'Kind', unit: 'text' },
      { key: 'minCredits', label: 'Minimum credits', unit: 'count' },
    ],
    operations: ['rows', 'count'], categories: ['academic'],
    keywords: ['curriculum', 'credits', 'requirement', 'requirements', 'degree', 'programme', 'program', 'core', 'elective', 'graduate'],
  },
  {
    id: 'academic_prerequisite', module: 'academic', paths: ['/prerequisites'], roles: ADMIN_HOD, scope: 'institution',
    description: 'The prerequisites and corequisites of one course, with the minimum grade points where one applies.',
    params: { courseCode: 'code' }, required: ['courseCode'],
    columns: [
      { key: 'courseCode', label: 'Course', unit: 'text' },
      { key: 'requiresCode', label: 'Requires', unit: 'text' },
      { key: 'kind', label: 'Kind', unit: 'text' },
      { key: 'minGradePoints', label: 'Minimum grade points', unit: 'text' },
    ],
    operations: ['rows', 'count'], categories: ['academic'],
    keywords: ['prerequisite', 'prerequisites', 'corequisite', 'corequisites', 'requires', 'required', 'require', 'before', 'precede', 'grade points', 'course'],
  },
]

const shape = (): never => { throw new Error('unexpected shape from the source route') }
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : shape())
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : shape())
const int = (v: unknown): number => (Number.isSafeInteger(v) ? (v as number) : shape())
const str = (v: unknown): string => (typeof v === 'string' ? v : shape())
const bool = (v: unknown): boolean => (typeof v === 'boolean' ? v : shape())
const norm = (s: unknown) => String(s).normalize('NFC').trim().toLowerCase()

export const projectors: Record<string, Projector> = {
  academic_terms(raw, args): Projection {
    const rows = arr(raw)
      .filter((r) => args.current === undefined || norm(args.current) !== 'true' || r.current === true)
      .map((r): Cell[] => [str(r.code), str(r.label), bool(r.current)])
    return { rows, complete: true, total: rows.length }
  },

  academic_curriculum(raw, args): Projection {
    const found = arr(raw).filter((c) => norm(c.programCode) === norm(args.programCode) && int(c.catalogYear) === Number(args.catalogYear))
    // One curriculum per programme and catalogue year; two matches would be an ambiguity, not an answer.
    if (found.length > 1) throw new Error('ambiguous curriculum')
    const cur = found[0]
    if (!cur) return { rows: [], complete: true, total: 0 }
    const head = [str(cur.programCode), String(int(cur.catalogYear)), int(cur.totalCredits)]
    const reqs = arr(cur.requirements)
    const rows = reqs.length === 0
      ? [[...head, null, null, null] as Cell[]]
      : reqs.map((q): Cell[] => [...head, str(q.code), str(q.kind), int(q.minCredits)])
    return { rows, complete: true, total: rows.length }
  },

  academic_prerequisite(raw, args): Projection {
    const rows = arr(raw)
      .filter((r) => norm(r.courseCode) === norm(args.courseCode))
      .map((r): Cell[] => [str(r.courseCode), str(r.requiresCode), str(r.kind), r.minGradePoints == null ? null : String(Number(r.minGradePoints))])
    return { rows, complete: true, total: rows.length }
  },
}
