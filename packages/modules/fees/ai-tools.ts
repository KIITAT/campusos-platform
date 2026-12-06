import type { Cell, Projection, Projector, ToolDef } from '@campusos/module-framework/ai-tools'

/**
 * The fee tools of the on-premises assistant (P2-25a1): the published schedule,
 * the scholarship rules and a term's refund brackets. Rules only: no award, no
 * student, no payment. The host reads the route as the asking user and hands the
 * result to these pure functions.
 */

const OFFICE = ['institution_admin', 'super_admin', 'accounts_staff'] as const
const ADMIN = ['institution_admin', 'super_admin'] as const

export const aiTools: readonly ToolDef[] = [
  {
    id: 'fees_items', module: 'fees', paths: ['/items'], roles: OFFICE, scope: 'institution',
    description: 'The fee schedule for one term: each charge with its amount, due date, admission year and category.',
    params: { termCode: 'code', programCode: 'code', label: 'text', admissionYear: 'year', category: 'code' }, required: ['termCode'],
    columns: [
      { key: 'termCode', label: 'Term', unit: 'text' },
      { key: 'programCode', label: 'Programme', unit: 'text' },
      { key: 'label', label: 'Charge', unit: 'text' },
      { key: 'amountPaise', label: 'Amount', unit: 'paise' },
      { key: 'dueOn', label: 'Due on', unit: 'date' },
      { key: 'admissionYear', label: 'Admission year', unit: 'text' },
      { key: 'category', label: 'Category', unit: 'text' },
    ],
    operations: ['rows', 'sum', 'count'], categories: ['fees'],
    keywords: ['fee', 'fees', 'tuition', 'charge', 'charges', 'schedule', 'due date', 'term fee', 'amount'],
  },
  {
    id: 'fees_scholarship', module: 'fees', paths: ['/scholarships'], roles: ADMIN, scope: 'institution',
    description: 'Scholarship rules: basis, percentage, minimum credits and minimum CGPA. No awards or people.',
    params: { code: 'code' }, required: [],
    columns: [
      { key: 'code', label: 'Code', unit: 'text' },
      { key: 'basis', label: 'Basis', unit: 'text' },
      { key: 'percent', label: 'Share', unit: 'percent' },
      { key: 'minCredits', label: 'Minimum credits', unit: 'count' },
      { key: 'minCgpa', label: 'Minimum CGPA', unit: 'text' },
    ],
    operations: ['rows', 'count'], categories: ['fees'],
    keywords: ['scholarship', 'scholarships', 'merit', 'need', 'waiver', 'minimum cgpa', 'eligibility', 'concession', 'credits', 'minimum credits', 'bursary', 'grant', 'financial aid', 'aid'],
  },
  {
    id: 'fees_refund', module: 'fees', paths: ['/refund-rules', '/items'], roles: ADMIN, scope: 'institution',
    description: 'Refund brackets for one term: the last date of each bracket and the percentage refunded.',
    params: { termCode: 'code' }, required: ['termCode'],
    columns: [
      { key: 'throughOn', label: 'Through', unit: 'date' },
      { key: 'refundPercent', label: 'Refund', unit: 'percent' },
    ],
    operations: ['rows', 'count'], categories: ['fees'],
    keywords: ['refund', 'refunds', 'withdraw', 'withdrawal', 'drop', 'bracket', 'refund rule'],
  },
]

const shape = (): never => { throw new Error('unexpected shape from the source route') }
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : shape())
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : shape())
const int = (v: unknown): number => (Number.isSafeInteger(v) ? (v as number) : shape())
const str = (v: unknown): string => (typeof v === 'string' ? v : shape())
const norm = (s: unknown) => String(s).normalize('NFC').trim().toLowerCase()
const day = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : str(v).slice(0, 10))

export const projectors: Record<string, Projector> = {
  fees_items(raw, args): Projection {
    const keep = (r: Record<string, unknown>) =>
      norm(r.termCode) === norm(args.termCode) &&
      (args.programCode === undefined || norm(r.programCode) === norm(args.programCode)) &&
      (args.label === undefined || norm(r.label) === norm(args.label))
    const year = args.admissionYear === undefined ? undefined : Number(args.admissionYear)
    const cat = args.category === undefined ? undefined : norm(args.category)
    // A line applies when each named dimension is null (general) or equal.
    const applies = (r: Record<string, unknown>) =>
      (year === undefined || r.admissionYear == null || r.admissionYear === year) &&
      (cat === undefined || r.category == null || norm(r.category) === cat)
    // P1-03d (fees/api/enrolment.ts priceListSql): one line per programme, term and label, the most
    // specific first, category before admission year. Resolved here only when every competing line
    // is decided by the named dimensions; a variant on an unnamed dimension may or may not apply.
    const groups = new Map<string, Record<string, unknown>[]>()
    for (const r of arr(raw).filter(keep).filter(applies)) {
      const k = `${norm(r.programCode)}|${norm(r.termCode)}|${str(r.label)}` // exact label, as priceListSql
      groups.set(k, [...(groups.get(k) ?? []), r])
    }
    const spec = (r: Record<string, unknown>) => (r.category != null ? 2 : 0) + (r.admissionYear != null ? 1 : 0)
    let complete = true
    const picked: Record<string, unknown>[] = []
    for (const g of groups.values()) {
      const open = g.some((r) => (year === undefined && r.admissionYear != null) || (cat === undefined && r.category != null))
      const top = Math.max(...g.map(spec))
      const best = open ? g : g.filter((r) => spec(r) === top)
      if (open || best.length > 1) complete = false
      picked.push(...best)
    }
    const rows = picked.map((r): Cell[] => [
      str(r.termCode), str(r.programCode), str(r.label), int(r.amountPaise), day(r.dueOn),
      r.admissionYear == null ? null : String(int(r.admissionYear)), r.category == null ? null : str(r.category),
    ])
    return { rows, complete, ...(complete ? { total: rows.length } : {}) }
  },

  fees_scholarship(raw, args): Projection {
    const rows = arr(raw)
      .filter((r) => args.code === undefined || norm(r.code) === norm(args.code))
      .map((r): Cell[] => [
        str(r.code), str(r.basis), r.percentBps == null ? null : int(r.percentBps) / 100, int(r.minCredits),
        r.minCgpa == null ? null : String(Number(r.minCgpa)),
      ])
    return { rows, complete: true, total: rows.length }
  },

  fees_refund(raw): Projection {
    const rows = arr(raw).map((r): Cell[] => [day(r.throughOn), int(r.refundBps) / 100])
    return { rows, complete: true, total: rows.length }
  },
}
