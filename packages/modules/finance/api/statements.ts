import { inflateRawSync } from 'node:zlib'
import { parseDecimal } from './numbers'

/**
 * Reading what a bank sends: CSV and XLSX downloads from net banking, MT940
 * and CAMT.053 files from a corporate account. No library and no service --
 * each format is read here, small enough to check by reading it.
 *
 * Every parser gives the same thing back: lines with a date, a narration, a
 * reference, money out or money in, and the balance where the bank gave one;
 * and the statement's opening and closing balances where the format has them.
 */

export interface StatementLine {
  txnDate: string
  valueDate?: string | null
  description: string
  reference?: string | null
  withdrawalPaise: number
  depositPaise: number
  balancePaise?: number | null
}

/** A row of the file that was not imported, by the number the file or sheet gives it. */
export interface RowProblem {
  row: number
  error: string
}

export interface ParsedStatement {
  skipped?: RowProblem[]
  /** What else was passed over or left empty; the rows themselves were read. */
  notes?: string[]
  format: 'csv' | 'xlsx' | 'mt940' | 'camt053'
  lines: StatementLine[]
  openingPaise?: number | null
  closingPaise?: number | null
  fromDate?: string | null
  toDate?: string | null
  /** The columns a CSV or a sheet was read by, to keep for the next file from that bank. */
  mapping?: ColumnMapping
}

export class StatementError extends Error {
  /** A column of the saved mapping that can never be right: it is emptied, so that the form does not offer it again. */
  forget?: 'drCr' | 'withdrawal' | 'deposit'
}

/** A cell quoted back, cut so that five rows and the advice fit the notice (NEW-1764). */
const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 40)}...` : s)
const unreadableBalance = (s: string) => `A balance could not be read and is left empty: ${clip(s)}.`
const zeroNote = (n: number) => `${n} entry(ies) of zero amount left out.`

/** The row's number in the file, kept beside the row because blank rows are dropped. */
const rowNumbers = new WeakMap<string[], number>()

/** The first few, so the message fits what a screen shows. */
export const listProblems = (p: RowProblem[]) =>
  p.slice(0, 5).map((x) => `Row ${x.row}: ${x.error}.`).join(' ') + (p.length > 5 ? ` And ${p.length - 5} more.` : '')

// --- amounts and dates --------------------------------------------------------------

const CURRENCY = /[₹$€£\s]|INR|USD|EUR|GBP/gi

/**
 * An amount as banks write it: "1,23,456.78", "(500.00)", "500.00 Dr",
 * "-500", "500-", "1.234,56" from a European bank. Paise, signed; null for an empty
 * cell and for one that cannot be read (see `blank`).
 */
export function bankAmount(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  let s = String(raw).trim()
  if (s === '' || s === '-' || s === '--') return null
  let out = false
  if (/^\(.*\)$/.test(s)) {
    out = true
    s = s.slice(1, -1)
  }
  const credit = /\s*(cr|c)\.?$/i.test(s)
  if (/\s*(dr|d)\.?$/i.test(s)) {
    out = true
    s = s.replace(/\s*(dr|d)\.?$/i, '')
  } else s = s.replace(/\s*(cr|c)\.?$/i, '')
  s = s.replace(CURRENCY, '')
  if (s.startsWith('-') || s.endsWith('-')) {
    out = true
    s = s.startsWith('-') ? s.slice(1) : s.slice(0, -1)
  }
  // "-500 Cr" says both, so it is no amount.
  if ((out && credit) || !/^\+?[\d.]/.test(s)) return null
  // "1.234,56": a comma for the decimal point, as SWIFT and much of Europe write.
  // A lone "1.234" may be three decimals, so it is refused, not read as grouping (NEW-1599).
  if (/^[1-9]\d{0,2}((\.\d{3})+,\d{1,2}|(\.\d{3}){2,})$/.test(s) || /^\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.')
  // Any other comma is left for parseDecimal to judge: "+12,50" is refused, not read as 1250 (NEW-1598).
  const v = parseDecimal(s, 2)
  return v === null ? null : out ? -v : v
}

/** A cell that says there is no amount: empty, dashes (Excel writes "₹ -" for zero), nil. */
const blank = (raw: unknown) => /^([-–—−*_.,0]*|nil|null|none|n\.?\/?a\.?)$/i.test(String(raw ?? '').replace(CURRENCY, ''))

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
}

const DATE_START = /^\W*(\d|(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?|mon(day)?|tue(s(day)?)?|wed(nesday)?|thu(rs(day)?)?|fri(day)?|sat(urday)?|sun(day)?)\b)/i

export type DateOrder = 'dmy' | 'mdy' | 'ymd'

const iso = (y: number, m: number, d: number): string | null => {
  if (y < 100) y += y >= 70 ? 1900 : 2000
  if (m < 1 || m > 12 || d < 1 || d > 31) return null
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCMonth() !== m - 1) return null
  return dt.toISOString().slice(0, 10)
}

/** A date as banks write it, day first unless told otherwise. A spreadsheet's serial number too. */
export function bankDate(raw: unknown, order: DateOrder = 'dmy'): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number' || /^\d{5}(\.\d+)?$/.test(String(raw).trim())) {
    const serial = Number(raw)
    // Days since 1899-12-30, the way Excel counts.
    if (serial > 20_000 && serial < 80_000) {
      return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000).toISOString().slice(0, 10)
    }
  }
  const s = String(raw).trim().replace(/\s+\d{1,2}:\d{2}(:\d{2})?(\s*[AP]M)?$/i, '')
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s)
  if (m) return iso(+m[1]!, +m[2]!, +m[3]!)
  m = /^(\d{1,2})[-/. ]([A-Za-z]{3,4})[-/. ,]*(\d{2,4})$/.exec(s)
  if (m && MONTHS[m[2]!.toLowerCase()]) return iso(+m[3]!, MONTHS[m[2]!.toLowerCase()]!, +m[1]!)
  m = /^([A-Za-z]{3,4})[-/. ](\d{1,2}),?[-/. ](\d{2,4})$/.exec(s)
  if (m && MONTHS[m[1]!.toLowerCase()]) return iso(+m[3]!, MONTHS[m[1]!.toLowerCase()]!, +m[2]!)
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s)
  if (m) return order === 'mdy' ? iso(+m[3]!, +m[1]!, +m[2]!) : iso(+m[3]!, +m[2]!, +m[1]!)
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s)
  if (m) return iso(+m[1]!, +m[2]!, +m[3]!)
  return null
}

// --- CSV ----------------------------------------------------------------------------

/** Rows of cells. Quotes, doubled quotes, and commas, semicolons or tabs as the separator. */
export function parseCsv(text: string): string[][] {
  text = text.replace(/^\uFEFF/, '')
  const firstLines = text.split(/\r?\n/).slice(0, 20).join('\n')
  const count = (c: string) => (firstLines.match(new RegExp(c === '\t' ? '\t' : `\\${c}`, 'g')) ?? []).length
  const sep = [',', ';', '\t', '|'].sort((a, b) => count(b) - count(a))[0]!
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let line = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"' && cell.trim() === '') {
      quoted = true
      cell = ''
    } else if (ch === sep) {
      row.push(cell.trim())
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell.trim())
      line++
      if (row.some((c) => c !== '')) {
        rowNumbers.set(row, line)
        rows.push(row)
      }
      row = []
      cell = ''
    } else cell += ch
  }
  row.push(cell.trim())
  if (row.some((c) => c !== '')) {
    rowNumbers.set(row, line + 1)
    rows.push(row)
  }
  return rows
}

/** Which column holds what. Header names as the bank wrote them. */
export interface ColumnMapping {
  date: string
  valueDate?: string
  description: string
  reference?: string
  withdrawal?: string
  deposit?: string
  /** One signed amount column, instead of two. */
  amount?: string
  /** A column saying Dr or Cr, beside an unsigned amount. */
  drCr?: string
  balance?: string
  dateOrder?: DateOrder
}

const GUESS: [keyof ColumnMapping, RegExp][] = [
  ['valueDate', /^value\s*d(a)?te?$/i],
  ['date', /^(txn|tran|transaction|posting|post|book(ing)?)?\s*\.?\s*date$|^date$/i],
  ['description', /narration|description|particulars|details|remarks|transaction\s*details/i],
  ['reference', /ref|chq|cheque|check|utr|instrument/i],
  ['balance', /balance|\bbal\b/i],
  ['withdrawal', /withdraw|debit|^dr\.?$|paid\s*out|money\s*out/i],
  ['deposit', /deposit|credit|^cr\.?$|paid\s*in|money\s*in/i],
  ['amount', /^(txn\s*|transaction\s*)?amount(\s*\(.*\))?$/i],
]

const DRCR_HEADING = /^((dr|debit|d)\.?\s*[/|\\-]?\s*(cr|credit|c)|(cr|credit|c)\.?\s*[/|\\-]?\s*(dr|debit|d))\.?(\s*indicator)?$/i
const TYPE_HEADING = /^((txn|tran|transaction)\s*)?type$/i

const SET = 'under "Save column mapping", with Date and Description filled in'
const named = (header: string[], cols: number[]) => cols.map((c) => `"${clip(header[c]!.trim())}"`).join(' and ')
const filled = (rows: string[][], c: number) => rows.map((r) => (r[c] ?? '').trim()).filter(Boolean)
/** A column of nothing but Dr and Cr. */
const marks = (rows: string[][], c: number) => {
  const values = filled(rows, c)
  return values.length > 0 && values.every((v) => MARK_WORD.test(v))
}
/** A heading that names both sides, over figures, is not one side's column (NEW-1861). */
function bothSides(name: string, body: string[][], c: number) {
  if (!DRCR_HEADING.test(name) && !(/debit|withdr|\bdr\b/i.test(name) && /credit|deposit|\bcr\b/i.test(name))) return false
  const values = filled(body, c)
  // Beside a Dr or Cr a figure is a shifted row or a footer, which is that row's fault.
  return !values.some((v) => MARK_WORD.test(v)) && values.some((v) => /\d/.test(v) && bankAmount(v) !== null)
}

/** A Dr/Cr column directly after a balance is the balance's own, never the side of the amount (NEW-1860). */
const balanceMarks = (header: string[], rows: string[][]) =>
  new Set(header.flatMap((h, c) => (/balance|\bbal\b/i.test(h) && (DRCR_HEADING.test((header[c + 1] ?? '').trim()) || marks(rows, c + 1)) ? [c + 1] : [])))

/**
 * Find the header row -- net banking downloads put the account holder's name
 * and address above it -- and say which column is which from its names. A
 * money, side or balance column is taken only where one column alone fits.
 */
export function guessMapping(rows: string[][]): { headerAt: number; mapping: ColumnMapping } | null {
  for (let r = 0; r < Math.min(rows.length, 40); r++) {
    const header = rows[r]!.map((c) => c.trim())
    const body = rows.slice(r + 1)
    const mapping: Partial<ColumnMapping> = {}
    const money = { balance: [] as number[], withdrawal: [] as number[], deposit: [] as number[], amount: [] as number[] }
    let both: number | undefined
    for (const [c, name] of header.entries()) {
      if (!name) continue
      const key = DRCR_HEADING.test(name) || TYPE_HEADING.test(name) ? undefined : GUESS.find(([k, re]) => (k in money || mapping[k] === undefined) && re.test(name))?.[0]
      if (key && !(key in money)) {
        ;(mapping as Record<string, string>)[key] = name
        continue
      }
      if (key !== 'balance' && bothSides(name, body, c)) both ??= c
      if (key && !marks(body, c)) money[key as keyof typeof money].push(c)
    }
    if (!mapping.date || !mapping.description || !(money.amount.length || money.withdrawal.length || money.deposit.length || both !== undefined)) continue
    if (both !== undefined) {
      throw new StatementError(`column ${named(header, [both])} names both money out and money in, so it is not clear what its figures are. If each says its side by a sign or a Dr/Cr column, set it as Amount ${SET}.`)
    }
    const after = balanceMarks(header, body)
    const drcr = header.flatMap((h, c) => (DRCR_HEADING.test(h) && !after.has(c) ? [c] : []))
    const types = header.flatMap((h, c) => (TYPE_HEADING.test(h) ? [c] : []))
    // A Type column counts beside a Dr/Cr column only if all it holds are words for a side.
    const says = (c: number) => filled(body, c).length > 0 && filled(body, c).every((v) => [OUT_WORD, IN_WORD].some((w) => w.test(v.toLowerCase().replace(/\.$/, ''))))
    const sides = drcr.length ? [...drcr, ...types.filter(says)] : types
    const two = money.amount.length && (money.withdrawal.length || money.deposit.length)
      ? [money.amount[0]!, (money.withdrawal[0] ?? money.deposit[0])!]
      : [...Object.values(money), money.amount.length ? sides : []].find((cols) => cols.length > 1)
    if (two) throw new StatementError(`columns ${named(header, two)} could each be the one to read. Set the columns to use ${SET}.`)
    for (const [key, cols] of Object.entries(money)) if (cols.length) (mapping as Record<string, string>)[key] = header[cols[0]!]!
    if (sides.length) mapping.drCr = header[sides[0]!]
    return { headerAt: r, mapping: mapping as ColumnMapping }
  }
  return null
}

// Words that say the side. Anything else in a type column ("NEFT", "Card payment") says nothing (NEW-1761).
const OUT_WORD = /^(d|dr|db|dbit|debit|withdrawal)$/
const IN_WORD = /^(c|cr|crdt|((direct|cash|cheque) )?(credit|deposit)|dividend)$/
/** What a Dr/Cr column holds, to know one under a heading that is not known. */
const MARK_WORD = /^(d|dr|db|dbit|debit|c|cr|crdt|credit)\.?$/i
const bare = (cell: unknown) => String(cell ?? '').replace(CURRENCY, '')
/** The amount says its side itself, by a sign, brackets or a mark. */
const ownSign = (cell: unknown) => /^[-+(]|[-)]$|(dr|cr|d|c)\.?$/i.test(bare(cell))
/** A figure of a summary where a date would be: "45000.00" is not a day of 2023. */
const AMOUNT_AS_DATE = /^(([1-9]\d*|0)\.\d\d|\d{1,3}(,\d{2,3})+(\.\d\d)?)$/
const SIDE_ADVICE = `Rows without a certain side: ${SET}, set "Dr Cr" to the column that says Dr or Cr; in a file of money in only, set Deposit to the amount column and leave Amount empty.`

interface Anchor {
  row: number
  balance: number | null
  /** What the row was read as; 0 where it was not stored. */
  net: number
}

/**
 * The running balance decides (NEW-1860). A row read as money in where the
 * balance fell by exactly that much, or the reverse, refuses the file. Not
 * judged: a row with no balance before it, or beside a gap; any other change.
 */
function checkBalances(chain: (Anchor | null)[], dates: string[]) {
  const reading = (newestFirst: boolean) => {
    let explained = 0
    const wrong: [Anchor, number][] = []
    for (const [i, row] of chain.entries()) {
      const before = chain[newestFirst ? i + 1 : i - 1]?.balance
      if (!row?.net || row.balance === null || before === null || before === undefined) continue
      const change = row.balance - before
      if (Math.abs(change) === Math.abs(row.net)) explained++
      if (change === -row.net) wrong.push([row, before])
    }
    return { explained, wrong }
  }
  const [first, last] = [dates[0] ?? '', dates.at(-1) ?? '']
  // One day throughout: the order is the one in which the balance adds up better.
  const orders = first === last ? [reading(false), reading(true)] : [reading(first > last)]
  const found = orders.sort((a, b) => b.explained - a.explained || a.wrong.length - b.wrong.length)[0]!.wrong[0]
  if (!found) return
  const [row, before] = found
  const rupees = (p: number) => (p / 100).toFixed(2)
  throw new StatementError(
    `Row ${row.row}: the balance goes from ${rupees(before)} to ${rupees(row.balance!)}, but the row reads as money ${row.net > 0 ? 'in' : 'out'}. ` +
      `Nothing was imported. Set the right columns ${SET}. If the file is right (rows not in date order, say) or the balance is the amount owed, leave Balance empty there, import again and compare the closing balance with your file.`,
  )
}

/**
 * Rows read by a mapping into statement lines. Rows that are not transactions
 * (totals, notes) are passed over; a dated row whose amount cannot be read is
 * left out whole and named in `skipped`.
 */
export function linesFromGrid(rows: string[][], mapping: ColumnMapping, skipped: RowProblem[] = [], csv = false, notes: string[] = []): StatementLine[] {
  const norm = (s: string) => s.trim().toLowerCase()
  const headerAt = rows.findIndex((r) => r.some((c) => norm(c) === norm(mapping.date)))
  if (headerAt < 0) throw new StatementError(`no column called "${mapping.date}" in that file`)
  const header = rows[headerAt]!.map(norm)
  const col = (name?: string) => (name ? header.indexOf(norm(name)) : -1)
  const at = {
    date: col(mapping.date),
    valueDate: col(mapping.valueDate),
    description: col(mapping.description),
    reference: col(mapping.reference),
    withdrawal: col(mapping.withdrawal),
    deposit: col(mapping.deposit),
    amount: col(mapping.amount),
    drCr: col(mapping.drCr),
    balance: col(mapping.balance),
  }
  if (at.description < 0) throw new StatementError(`no column called "${mapping.description}" in that file`)
  const after = balanceMarks(rows[headerAt]!, rows.slice(headerAt + 1))
  for (const key of ['amount', 'withdrawal', 'deposit', 'drCr', 'balance'] as const) {
    const name = mapping[key]
    if (!name) continue
    if (at[key] < 0) throw new StatementError(`no column called "${name}" in that file. Set the columns again ${SET}.`)
    if (header.filter((h, c) => h === norm(name) && !(key === 'drCr' && after.has(c))).length > 1) throw new StatementError(`two columns are headed "${clip(name)}"; rename one in the file.`)
  }
  // Of two headed alike, the one that is not the balance's.
  if (mapping.drCr) at.drCr = header.findIndex((h, c) => h === norm(mapping.drCr!) && !after.has(c))
  if (mapping.drCr && at.drCr < 0) at.drCr = col(mapping.drCr)
  // Refused whoever saved them: a saved guess cannot be told from a person's choice.
  const never = (key: NonNullable<StatementError['forget']>, why: string) => {
    const label = { drCr: 'Dr Cr', withdrawal: 'Withdrawal', deposit: 'Deposit' }[key]
    throw Object.assign(new StatementError(`column "${clip(rows[headerAt]![at[key]]!.trim())}" ${why} "${label}" has been emptied for this bank. ${key === 'drCr' ? 'Set it to the column that says Dr or Cr for the amount, or leave it empty if amounts carry their own sign,' : 'If each figure says its side by a sign or a Dr/Cr column, set it as Amount'} ${SET}.`), { forget: key })
  }
  if (at.amount >= 0 && after.has(at.drCr) && !TYPE_HEADING.test(header[at.drCr]!)) never('drCr', 'is the balance\'s own Dr or Cr, not the amount\'s.')
  for (const key of ['withdrawal', 'deposit'] as const) {
    if (at[key] >= 0 && bothSides(rows[headerAt]![at[key]]!.trim(), rows.slice(headerAt + 1), at[key])) never(key, 'names both money out and money in.')
  }
  const cells = at.amount >= 0 ? ([['amount', at.amount]] as const) : ([['withdrawal', at.withdrawal], ['deposit', at.deposit]] as const)
  // A bank that ends every line with a comma gives every dated row the same empty cells past the header.
  const figure = (r: string[]) => csv && AMOUNT_AS_DATE.test((r[at.date] ?? '').trim())
  const dateOf = (r: string[]) => (figure(r) ? null : bankDate(r[at.date], mapping.dateOrder))
  const dated = rows.filter((r, i) => i > headerAt && dateOf(r))
  const lastDated = dated.length ? rows.lastIndexOf(dated[dated.length - 1]!) : -1
  const trailing = dated.every((r) => r.length === dated[0]!.length && r.slice(header.length).every((c) => c === ''))
  // A column that writes money out as negative: what has no sign in it came in.
  // Not where a debit word stands beside a bare amount: there a bare amount can be a debit.
  const bareDebit = (r: string[]) => at.drCr >= 0 && OUT_WORD.test(norm(r[at.drCr] ?? '').replace(/\.$/, '')) && !ownSign(r[at.amount]) && !!bankAmount(r[at.amount])
  const signed = at.amount >= 0 && dated.some((r) => (bankAmount(r[at.amount]) ?? 0) < 0) && !dated.some(bareDebit)
  // A column that writes every withdrawal with a minus says the side; a lone one may be a withdrawal given back (NEW-1864).
  // "500 Dr" is a mark, not a minus.
  const minus = (cell: unknown) => (bankAmount(cell) ?? 0) < 0 && !/(dr|d)\.?\)?$/i.test(bare(cell))
  const minusOut =
    at.withdrawal >= 0 &&
    dated.filter((r) => minus(r[at.withdrawal])).length > 1 &&
    dated.every((r) => blank(r[at.withdrawal]) || bankAmount(r[at.withdrawal]) === 0 || minus(r[at.withdrawal]))
  // With one of the two columns alone, no other column may say a row went the other way (NEW-1862).
  const lone = at.amount >= 0 || (at.withdrawal >= 0) === (at.deposit >= 0) ? null : at.deposit >= 0 ? ('deposit' as const) : ('withdrawal' as const)
  if (lone) {
    const other = lone === 'deposit' ? OUT_WORD : IN_WORD
    for (const [c, h] of header.entries()) {
      if (after.has(c) || !(DRCR_HEADING.test(h) || TYPE_HEADING.test(h) || marks(dated, c))) continue
      if (dated.some((r) => other.test(norm(r[c] ?? '').replace(/\.$/, '')) && bankAmount(r[at[lone]]))) {
        throw new StatementError(`column "${clip(rows[headerAt]![c]!.trim())}" says money ${lone === 'deposit' ? 'out' : 'in'} on rows of a file read as money ${lone === 'deposit' ? 'in' : 'out'} only. Set "Dr Cr" to it and Amount to the figures ${SET}.`)
      }
    }
    notes.push(`Every amount was read as money ${lone === 'deposit' ? 'in' : 'out'}: only that column is set for this bank.`)
  }
  if (at.amount >= 0) {
    const cell = (r: string[], c: number) => (r[c] ?? '').trim()
    if (at.drCr < 0 || !marks(dated, at.drCr)) {
      // Never guess past a column that may say the side: a debit beside an unsigned amount would become a deposit (NEW-1816).
      for (let c = 0; c < Math.max(header.length, dated[0]?.length ?? 0); c++) {
        if (c === at.amount || c === at.drCr || after.has(c) || !marks(dated, c)) continue
        if (!dated.some((r) => /^d/i.test(cell(r, c)) && (bankAmount(r[at.amount]) ?? 0) > 0 && !ownSign(r[at.amount]))) continue
        const name = rows[headerAt]![c]?.trim()
        throw new StatementError(
          `${name ? `column "${clip(name)}"` : `column ${c + 1}`} says Dr or Cr, and amounts beside its Dr have no sign. ` +
            `If it is the Dr/Cr column, ${name ? '' : 'give it a heading and '}set "Dr Cr" to that heading ${SET}; if not, remove the column from the file.`,
        )
      }
    }
  }
  const out: StatementLine[] = []
  let unsure = false
  // The balance's own mark says whether it is overdrawn.
  const balanceMark = after.has(at.balance + 1) && at.balance + 1 !== at.drCr && at.balance >= 0 ? at.balance + 1 : -1
  const chain: (Anchor | null)[] = []
  const chainDates: string[] = []
  for (const [i, row] of rows.entries()) {
    if (i <= headerAt) continue
    const date = dateOf(row)
    if (!date) {
      if (lastDated >= 0 && i > lastDated && figure(row)) continue
      // A date written another way starts with a day, a month or a weekday (NEW-1765); "Total 1 rows" does not (NEW-1811).
      const written = (row[at.date] ?? '').trim()
      if (/\d/.test(written) && DATE_START.test(written) && cells.some(([, c]) => bankAmount(row[c]))) {
        skipped.push({ row: rowNumbers.get(row) ?? i + 1, error: `date "${clip(written)}" is not a date` })
        chain.push(null)
      }
      continue
    }
    // An unquoted "1,180.00" is two cells and pushes the rest along (NEW-1767). A sheet's cells do not move.
    // shortcut: not caught where every dated row is shifted and ends empty; a balance check would find it.
    if (csv && row.length > header.length && !trailing) {
      skipped.push({ row: rowNumbers.get(row) ?? i + 1, error: 'it has more cells than the header; put quotes around a value with a comma, or give every column a heading' })
      chain.push(null)
      continue
    }
    const balance = at.balance >= 0 ? bankAmount(row[at.balance]) : null
    const overdrawn = balanceMark >= 0 && /^d/i.test((row[balanceMark] ?? '').trim())
    const anchor = { row: rowNumbers.get(row) ?? i + 1, balance: balance !== null && overdrawn ? -Math.abs(balance) : balance, net: 0 }
    chain.push(anchor)
    chainDates.push(date)
    const bad = cells.find(([, c]) => !blank(row[c]) && bankAmount(row[c]) === null)
    if (bad) {
      skipped.push({ row: rowNumbers.get(row) ?? i + 1, error: `${bad[0]} "${clip(row[bad[1]]!)}" is not an amount` })
      continue
    }
    let out_ = 0
    let in_ = 0
    if (at.amount >= 0) {
      const v = bankAmount(row[at.amount]) ?? 0
      const dc = at.drCr >= 0 ? norm(row[at.drCr] ?? '') : ''
      const word = dc.replace(/\.$/, '')
      const debit = OUT_WORD.test(word)
      const credit = IN_WORD.test(word)
      // A debit word wins. A credit word holds unless the amount says money out (NEW-1815). Without either word the
      // cell says it, or else a signed column does, never for a word that reads as a debit.
      const sure = debit || (credit ? v > 0 : ownSign(row[at.amount]) || (signed && !/debit|withdr|^d(\b|[bdr])|\bdr\b/.test(dc)))
      if (v && !sure) {
        const amount = `amount "${clip(row[at.amount]!)}"`
        const type = `type "${clip(row[at.drCr] ?? '')}"`
        const error = credit ? `${type} says money in, and ${amount} says money out` : at.drCr >= 0 ? `${type} is not Dr or Cr, and ${amount} has no sign` : `${amount} has no sign and no column says Dr or Cr`
        skipped.push({ row: rowNumbers.get(row) ?? i + 1, error })
        unsure = true
        continue
      }
      const sided = debit ? -Math.abs(v) : v
      if (sided < 0) out_ = -sided
      else in_ = sided
    } else {
      const w = bankAmount(row[at.withdrawal]) ?? 0
      const d = bankAmount(row[at.deposit]) ?? 0
      // The column says the side. A cell that says otherwise is not certain (NEW-1818).
      const wrong =
        w && (/(cr|c)\.?\)?$/i.test(bare(row[at.withdrawal])) || (w < 0 && !minusOut && !/(dr|d)\.?\)?$/i.test(bare(row[at.withdrawal]))))
          ? (['withdrawal', at.withdrawal] as const)
          : d < 0
            ? (['deposit', at.deposit] as const)
            : null
      if (wrong) {
        skipped.push({ row: rowNumbers.get(row) ?? i + 1, error: `${wrong[0]} "${clip(row[wrong[1]]!)}" has a sign or mark that disagrees with its column` })
        continue
      }
      out_ = Math.abs(w)
      in_ = d
    }
    if (out_ === 0 && in_ === 0) continue
    // A row with both is two lines' worth of money in one; keep the net.
    if (out_ && in_) {
      const net = in_ - out_
      out_ = net < 0 ? -net : 0
      in_ = net > 0 ? net : 0
      if (!out_ && !in_) continue
    }
    anchor.net = in_ - out_
    if (balance === null && !blank(row[at.balance])) notes.push(`Row ${rowNumbers.get(row) ?? i + 1}: balance "${clip(row[at.balance]!)}" could not be read and is left empty.`)
    out.push({
      txnDate: date,
      valueDate: at.valueDate >= 0 ? bankDate(row[at.valueDate], mapping.dateOrder) : null,
      description: (row[at.description] ?? '').replace(/\s+/g, ' ').trim() || '(no narration)',
      reference: at.reference >= 0 ? (row[at.reference] ?? '').trim() || null : null,
      withdrawalPaise: out_,
      depositPaise: in_,
      balancePaise: balance,
    })
  }
  checkBalances(chain, chainDates)
  // Nothing here can tell a card statement from a bank's (NEW-1905).
  if (at.amount >= 0 && at.balance < 0 && !(at.drCr >= 0 && marks(dated, at.drCr))) notes.unshift('Check that purchases and refunds are on the right side: a card statement often has them the other way round.')
  if (unsure) notes.unshift(SIDE_ADVICE)
  return out
}

// --- XLSX ---------------------------------------------------------------------------

/** The files inside a zip, by name: enough of the format to open a spreadsheet. */
export function unzip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new StatementError('that is not a spreadsheet (.xlsx) file')
  const entries = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const out = new Map<string, Buffer>()
  for (let e = 0; e < entries; e++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new StatementError('that spreadsheet is damaged')
    const method = buf.readUInt16LE(p + 10)
    const compressed = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const local = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    const lNameLen = buf.readUInt16LE(local + 26)
    const lExtraLen = buf.readUInt16LE(local + 28)
    const start = local + 30 + lNameLen + lExtraLen
    const data = buf.subarray(start, start + compressed)
    if (method === 0) out.set(name, Buffer.from(data))
    else if (method === 8) out.set(name, inflateRawSync(data))
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

const unescapeXml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&')

const colIndex = (ref: string) => {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A'
  let n = 0
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

/** "1180.5000000000002" is how a sheet may store 1180.5. Anything further from two places stays as written. */
const plainNumber = (v: string) => {
  const n = Number(v)
  const two = Math.round(n * 100) / 100
  return /[.eE]/.test(v) && Math.abs(n - two) <= Math.abs(n) * 1e-14 ? String(two) : v
}

/** The first sheet of a workbook, as rows of cells. */
export function xlsxRows(buf: Buffer): string[][] {
  const files = unzip(buf)
  const shared: string[] = []
  const ss = files.get('xl/sharedStrings.xml')?.toString('utf8')
  if (ss) {
    for (const si of ss.match(/<si>[\s\S]*?<\/si>/g) ?? []) {
      shared.push(unescapeXml((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join('')))
    }
  }
  const sheetName = [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0]
  if (!sheetName) throw new StatementError('that workbook has no sheet')
  const sheet = files.get(sheetName)!.toString('utf8')
  const rows: string[][] = []
  for (const r of sheet.match(/<row[^>]*>[\s\S]*?<\/row>/g) ?? []) {
    const row: string[] = []
    for (const c of r.match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) ?? []) {
      const ref = /r="([A-Z]+\d+)"/.exec(c)?.[1] ?? ''
      const type = /t="(\w+)"/.exec(c)?.[1]
      const v = /<v>([\s\S]*?)<\/v>/.exec(c)?.[1]
      let value = ''
      if (type === 's' && v !== undefined) value = shared[Number(v)] ?? ''
      else if (type === 'inlineStr') value = unescapeXml((/<t[^>]*>([\s\S]*?)<\/t>/.exec(c)?.[1] ?? '').replace(/<[^>]+>/g, ''))
      else if (v !== undefined) value = type && type !== 'n' ? unescapeXml(v) : plainNumber(v)
      row[colIndex(ref)] = value.trim()
    }
    for (let i = 0; i < row.length; i++) row[i] ??= ''
    if (row.some((x) => x !== '')) {
      rowNumbers.set(row, Number(/^<row[^>]*?\sr="(\d+)"/.exec(r)?.[1] ?? rows.length + 1))
      rows.push(row)
    }
  }
  return rows
}

// --- MT940 --------------------------------------------------------------------------

/**
 * SWIFT MT940: tagged fields, a statement line in :61: and its narration in
 * the :86: that follows it. Balances in :60F:/:60M: and :62F:/:62M:.
 */
export function parseMt940(text: string): ParsedStatement {
  const fields: [string, string][] = []
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const m = /^:(\d{2}[A-Z]?):(.*)$/.exec(raw)
    if (m) fields.push([m[1]!, m[2]!])
    else if (fields.length && raw.trim() !== '-' && !raw.startsWith('{') && raw.trim() !== '') {
      fields[fields.length - 1]![1] += `\n${raw}`
    }
  }
  if (!fields.some(([t]) => t === '61')) throw new StatementError('no statement lines (:61:) in that MT940 file')
  const notes: string[] = []
  let zero = 0
  const swift = (v: string) => parseDecimal(v.replace(',', '.'), 2)
  const balance = (v: string) => {
    const m = /^([CD])(\d{6})([A-Z]{3})([\d,.]+)/.exec(v.trim())
    const amount = m && swift(m[4]!)
    // Left empty unless it has a point the standard does not: that would be a wrong figure (NEW-1766).
    if (!m || amount == null) {
      if (/\d\.\d/.test(v)) throw new StatementError(`a balance could not be read: ${clip(v.trim())}`)
      notes.push(unreadableBalance(v.trim()))
      return null
    }
    return { date: bankDate(m[2]!.replace(/^(\d{2})(\d{2})(\d{2})$/, '20$1-$2-$3')), paise: m[1] === 'D' ? -amount : amount }
  }
  const lines: StatementLine[] = []
  let opening: number | null = null
  let closing: number | null = null
  for (let i = 0; i < fields.length; i++) {
    const [tag, value] = fields[i]!
    if ((tag === '60F' || tag === '60M') && opening === null) opening = balance(value)?.paise ?? null
    if (tag === '62F' || tag === '62M') closing = balance(value)?.paise ?? null
    if (tag !== '61') continue
    const first = value.split('\n')[0]!
    const m = /^(\d{6})(\d{4})?(R?[CD])([A-Z])?([\d,.]+)([A-Z][A-Z0-9]{3})?(.*)$/.exec(first)
    if (!m) throw new StatementError(`a statement line could not be read: ${first}`)
    const [, yymmdd, , mark, , amount, , rest] = m
    const date = bankDate(yymmdd!.replace(/^(\d{2})(\d{2})(\d{2})$/, '20$1-$2-$3'))!
    const v = swift(amount!)
    if (v === null) throw new StatementError(`a statement line could not be read: ${first}`)
    // The books take no line of nothing, and one must not fail the file (NEW-1768).
    if (v === 0) {
      zero++
      continue
    }
    // RC and RD are reversals: a reversed credit takes money out.
    const out = mark === 'D' || mark === 'RC'
    const [customerRef, bankRef] = (rest ?? '').split('//')
    const narration = fields[i + 1]?.[0] === '86' ? fields[i + 1]![1] : value.split('\n').slice(1).join(' ')
    lines.push({
      txnDate: date,
      valueDate: date,
      description: narration.replace(/\n/g, ' ').replace(/\?\d{2}/g, ' ').replace(/\s+/g, ' ').trim() || '(no narration)',
      reference: (customerRef && customerRef !== 'NONREF' ? customerRef : bankRef)?.trim() || null,
      withdrawalPaise: out ? v : 0,
      depositPaise: out ? 0 : v,
      balancePaise: null,
    })
  }
  if (zero) notes.push(zeroNote(zero))
  return { notes, format: 'mt940', lines, openingPaise: opening, closingPaise: closing }
}

// --- CAMT.053 -----------------------------------------------------------------------

const tag = (xml: string, name: string): string | null => {
  const m = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml)
  return m ? m[1]!.trim() : null
}
const tags = (xml: string, name: string): string[] =>
  xml.match(new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>[\\s\\S]*?</(?:\\w+:)?${name}>`, 'g')) ?? []

const camtAmount = (v: string | null) => parseDecimal((v ?? '').replace(/(\.\d\d)0+$/, '$1'), 2)

/** ISO 20022 camt.053: a bank-to-customer statement, entries in <Ntry>, balances in <Bal>. */
export function parseCamt053(text: string): ParsedStatement {
  const stmt = tag(text, 'Stmt')
  if (!stmt) throw new StatementError('that is not a camt.053 statement')
  const notes: string[] = []
  const more = tags(text, 'Stmt').length - 1
  if (more > 0) notes.push(`NOT imported: ${more} more statement(s) in this file; only the first was read.`)
  let zero = 0
  let opening: number | null = null
  let closing: number | null = null
  for (const bal of tags(stmt, 'Bal')) {
    const code = tag(tag(bal, 'Tp') ?? '', 'Cd')
    const amt = camtAmount(tag(bal, 'Amt'))
    if (amt === null) {
      if (['OPBD', 'PRCD', 'CLBD'].includes(code ?? '')) notes.push(unreadableBalance(tag(bal, 'Amt') ?? ''))
      continue
    }
    const signed = tag(bal, 'CdtDbtInd') === 'DBIT' ? -amt : amt
    if (code === 'OPBD' || code === 'PRCD') opening ??= signed
    if (code === 'CLBD') closing = signed
  }
  const lines: StatementLine[] = []
  for (const [i, e] of tags(stmt, 'Ntry').entries()) {
    const amt = camtAmount(tag(e, 'Amt'))
    if (amt === null) throw new StatementError(`entry ${i + 1}: amount "${clip(tag(e, 'Amt') ?? '')}" is not an amount`)
    // A reversal entry (RvslInd) already carries its own side; the original had the other one.
    const side = tag(e, 'CdtDbtInd')
    if (side !== 'DBIT' && side !== 'CRDT') throw new StatementError(`entry ${i + 1}: it does not say whether it is a credit or a debit`)
    const out = side === 'DBIT'
    const booked = tag(tag(e, 'BookgDt') ?? '', 'Dt') ?? tag(tag(e, 'BookgDt') ?? '', 'DtTm')?.slice(0, 10)
    const value = tag(tag(e, 'ValDt') ?? '', 'Dt')
    const narration = [
      ...tags(e, 'Ustrd').map((u) => tag(u, 'Ustrd')),
      tag(e, 'AddtlNtryInf'),
      tag(tag(e, 'RltdPties') ?? '', 'Nm'),
    ]
      .filter(Boolean)
      .map((s) => unescapeXml(s!))
      .join(' ')
    const ref = tag(e, 'EndToEndId') ?? tag(e, 'AcctSvcrRef') ?? tag(e, 'InstrId')
    const date = bankDate(booked ?? value ?? '')
    if (!date) {
      notes.push(`Entry ${i + 1}: left out, it has no date that can be read.`)
      continue
    }
    if (amt === 0) {
      zero++
      continue
    }
    lines.push({
      txnDate: date,
      valueDate: value ? bankDate(value) : null,
      description: narration.replace(/\s+/g, ' ').trim() || '(no narration)',
      reference: ref && ref !== 'NOTPROVIDED' ? unescapeXml(ref) : null,
      withdrawalPaise: out ? amt : 0,
      depositPaise: out ? 0 : amt,
      balancePaise: null,
    })
  }
  if (zero) notes.push(zeroNote(zero))
  return { notes, format: 'camt053', lines, openingPaise: opening, closingPaise: closing }
}

// --- any of them --------------------------------------------------------------------

/** Read a statement file, working out its format from its contents. */
export function parseStatement(bytes: Buffer, fileName: string, mapping?: ColumnMapping | null, dateOrder?: DateOrder): ParsedStatement {
  let parsed: ParsedStatement
  const skipped: RowProblem[] = []
  const notes: string[] = []
  if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    const rows = xlsxRows(bytes)
    const guess = mapping ? null : guessMapping(rows)?.mapping
    const m = mapping ?? (guess && { ...guess, dateOrder })
    if (!m) throw new StatementError('could not find the date, narration and amount columns; set the columns for this bank first')
    parsed = { format: 'xlsx', lines: linesFromGrid(rows, m, skipped, false, notes), mapping: m, notes }
  } else if (bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    throw new StatementError('that is an old .xls workbook; save it as .xlsx or .csv and import that')
  } else {
    const text = bytes.toString('utf8')
    if (/<(\w+:)?BkToCstmrStmt/.test(text)) parsed = parseCamt053(text)
    else if (/^:20:/m.test(text) && /^:61:/m.test(text)) parsed = parseMt940(text)
    else {
      const rows = parseCsv(text)
      const guess = mapping ? null : guessMapping(rows)?.mapping
      const m = mapping ?? (guess && { ...guess, dateOrder })
      if (!m) throw new StatementError('could not find the date, narration and amount columns; set the columns for this bank first')
      parsed = { format: 'csv', lines: linesFromGrid(rows, m, skipped, true, notes), mapping: m, notes }
    }
  }
  if (parsed.lines.length === 0) {
    throw new StatementError(`no transactions found in ${fileName}${skipped.length ? `. ${listProblems(skipped)}` : ''}${notes.includes(SIDE_ADVICE) ? ` ${SIDE_ADVICE}` : ''}`)
  }
  parsed.skipped = skipped
  const dates = parsed.lines.map((l) => l.txnDate).sort()
  parsed.fromDate = dates[0]
  parsed.toDate = dates[dates.length - 1]
  return parsed
}
