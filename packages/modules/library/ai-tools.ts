import type { Cell, Projection, Projector, ToolDef } from '@campusos/module-framework/ai-tools'

/**
 * The library tools of the on-premises assistant (P2-25a1): the catalogue (title,
 * copies, available), the circulation rules and the count inside. Presence of an
 * individual is never read. The host reads the route as the asking user and
 * hands the result to these pure functions.
 */

const DESK = ['institution_admin', 'super_admin', 'library_staff'] as const
const READERS = ['institution_admin', 'super_admin', 'hod', 'faculty', 'library_staff', 'student'] as const

export const aiTools: readonly ToolDef[] = [
  {
    id: 'library_catalogue', module: 'library', paths: ['/titles'], roles: READERS, scope: 'institution',
    description: 'Search the library catalogue by title or author: each match with its copies and how many are available.',
    params: { q: 'text' }, required: [],
    columns: [
      { key: 'title', label: 'Title', unit: 'text' },
      { key: 'copies', label: 'Copies', unit: 'count' },
      { key: 'available', label: 'Available', unit: 'count' },
    ],
    operations: ['rows', 'count'], categories: ['library'],
    keywords: ['book', 'books', 'catalogue', 'catalog', 'title', 'copies', 'available', 'author', 'library'],
  },
  {
    id: 'library_rules', module: 'library', paths: ['/settings'], roles: DESK, scope: 'institution',
    description: 'Library lending rules: loan days, grace days, loan limit, renewals and the fine per day.',
    params: {}, required: [],
    columns: [
      { key: 'loanDays', label: 'Loan days', unit: 'count' },
      { key: 'graceDays', label: 'Grace days', unit: 'count' },
      { key: 'maxConcurrentLoans', label: 'Books at a time', unit: 'count' },
      { key: 'maxRenewals', label: 'Renewals', unit: 'count' },
      { key: 'finePerDayPaise', label: 'Fine per day', unit: 'paise' },
    ],
    operations: ['rows'], categories: ['library'],
    keywords: ['loan', 'loans', 'fine', 'fines', 'renewal', 'renewals', 'grace', 'lending', 'rules', 'borrow'],
  },
  {
    id: 'library_count', module: 'library', paths: ['/occupancy'], roles: DESK, scope: 'institution',
    description: 'How many people are inside the library right now.',
    params: {}, required: [],
    columns: [{ key: 'inside', label: 'Inside now', unit: 'count' }],
    operations: ['rows'], categories: ['library'],
    keywords: ['inside', 'occupancy', 'crowd', 'people in', 'visitors', 'present now', 'how many'],
  },
]

const shape = (): never => { throw new Error('unexpected shape from the source route') }
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : shape())
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : shape())
const int = (v: unknown): number => (Number.isSafeInteger(v) ? (v as number) : shape())
const str = (v: unknown): string => (typeof v === 'string' ? v : shape())

export const projectors: Record<string, Projector> = {
  library_catalogue(raw): Projection {
    const page = obj(raw)
    const rows = arr(page.rows).map((r): Cell[] => [str(r.title), int(r.copies), int(r.available)])
    // `next` marks a page that is not the whole catalogue; the source's own total is the only count.
    return { rows, complete: page.next === null, total: int(page.total) }
  },

  library_rules(raw): Projection {
    const r = obj(raw)
    return { rows: [[int(r.loanDays), int(r.graceDays), int(r.maxConcurrentLoans), int(r.maxRenewals), int(r.finePerDayPaise)]], complete: true, total: 1 }
  },

  library_count(raw): Projection {
    return { rows: [[int(obj(raw).inside)]], complete: true, total: 1 }
  },
}
