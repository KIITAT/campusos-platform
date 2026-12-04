import type { Args, Cell, Projection, Projector, ToolDef } from '@campusos/module-framework/ai-tools'

/**
 * The finance tools of the on-premises assistant (P2-25a1).
 *
 * Three read-only sources, each projected to a fixed list of columns. Nothing
 * here receives a credential or a fetcher: the host reads the route as the asking
 * user and hands the result to these pure functions.
 */

const OFFICE = ['institution_admin', 'super_admin', 'accounts_staff'] as const

export const aiTools: readonly ToolDef[] = [
  {
    id: 'finance_budget', module: 'finance', paths: ['/budgets'], roles: OFFICE, scope: 'institution',
    description: 'Budget, actual spend and remaining amount per cost centre and account for one fiscal year.',
    params: { year: 'year', costCenter: 'text' }, required: ['year'],
    columns: [
      { key: 'costCenter', label: 'Cost centre', unit: 'text' },
      { key: 'accountCode', label: 'Account', unit: 'text' },
      { key: 'budgetPaise', label: 'Budget', unit: 'paise' },
      { key: 'actualPaise', label: 'Actual', unit: 'paise' },
      { key: 'remainingPaise', label: 'Remaining', unit: 'paise' },
      { key: 'hardLimit', label: 'Hard limit', unit: 'boolean' },
    ],
    operations: ['rows', 'sum', 'count'], categories: ['finance'], statementTimeoutMs: 10000,
    keywords: ['budget', 'budgets', 'spend', 'spent', 'remaining', 'cost centre', 'department budget', 'overspent'],
  },
  {
    id: 'finance_period', module: 'finance', paths: ['/periods'], roles: OFFICE, scope: 'institution',
    description: 'Whether an accounting month is locked, for a year and optionally one month.',
    params: { year: 'year', month: 'month' }, required: ['year'],
    columns: [
      { key: 'year', label: 'Year', unit: 'text' },
      { key: 'month', label: 'Month', unit: 'text' },
      { key: 'locked', label: 'Locked', unit: 'boolean' },
    ],
    operations: ['rows', 'count', 'equal'], categories: ['finance'],
    keywords: ['period', 'month', 'locked', 'closed', 'close', 'books closed', 'month end'],
  },
  {
    id: 'finance_balance', module: 'finance', paths: ['/trial-balance'], roles: OFFICE, scope: 'institution',
    description: 'Total debits and credits of the trial balance between two dates, and whether they are equal.',
    params: { from: 'date', to: 'date' }, required: ['from', 'to'],
    columns: [
      { key: 'from', label: 'From', unit: 'date' },
      { key: 'to', label: 'To', unit: 'date' },
      { key: 'debitPaise', label: 'Debits', unit: 'paise' },
      { key: 'creditPaise', label: 'Credits', unit: 'paise' },
      { key: 'balanced', label: 'Debits equal credits', unit: 'boolean' },
    ],
    operations: ['rows', 'equal'], categories: ['finance'], statementTimeoutMs: 10000,
    keywords: ['trial balance', 'debit', 'debits', 'credit', 'credits', 'balanced', 'books balance', 'ledger total'],
  },
]

const shape = (): never => { throw new Error('unexpected shape from the source route') }
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : shape())
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : shape())
const int = (v: unknown): number => (Number.isSafeInteger(v) ? (v as number) : shape())
const str = (v: unknown): string => (typeof v === 'string' ? v : shape())
const bool = (v: unknown): boolean => (typeof v === 'boolean' ? v : shape())
const norm = (s: unknown) => String(s).normalize('NFC').trim().toLowerCase()
const asDay = (v: unknown, name: string): number => {
  const s = String(v)
  const t = Date.parse(`${s}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) throw new Error(`${name} is not a date`)
  return t
}

/**
 * Argument checks the host runs BEFORE it reads the source route (NEW-414): the trial balance is
 * costly, so a period over 366 days is refused without running it. The projector repeats the check.
 */
export function checkBalanceArgs(args: Readonly<Args>): void {
  const days = (asDay(args.to, 'to') - asDay(args.from, 'from')) / 86_400_000 + 1
  if (days < 1 || days > 366) throw new Error('the period must be 1 to 366 days')
}
export const preflight: Record<string, (args: Readonly<Args>) => void> = { finance_balance: checkBalanceArgs }

export const projectors: Record<string, Projector> = {
  finance_budget(raw, args: Readonly<Args>): Projection {
    const want = args.costCenter === undefined ? null : norm(args.costCenter)
    const rows = arr(obj(raw).rows)
      .filter((r) => want === null || norm(r.costCenter) === want)
      .map((r): Cell[] => [str(r.costCenter), str(r.accountCode), int(r.budgetPaise), int(r.actualPaise), int(r.remainingPaise), bool(r.hardLimit)])
    return { rows, complete: true, total: rows.length }
  },

  finance_period(raw, args): Projection {
    const rows = arr(raw)
      .filter((r) => args.month === undefined || int(r.month) === Number(args.month))
      .map((r): Cell[] => [String(int(r.year)), String(int(r.month)), bool(r.locked)])
    return { rows, complete: true, total: rows.length }
  },

  finance_balance(raw, args): Projection {
    const t = obj(obj(raw).totals)
    checkBalanceArgs(args)
    // The source's own totals: summing the rows would count each group and its leaves twice.
    const debit = int(t.debitPaise)
    const credit = int(t.creditPaise)
    return { rows: [[String(args.from), String(args.to), debit, credit, debit === credit]], complete: true, total: 1 }
  },
}
