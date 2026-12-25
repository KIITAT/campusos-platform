/**
 * The offline journal entry of a till bill, shared by the POS server and the desktop till (P2-24b D2380b, D2401).
 * No import but node:crypto: the desktop loads this file with plain node.
 */
import { createHash } from 'node:crypto'

/** The gap a lost-desktop release leaves (NEW-1478). The server's release and the desktop's limit must use the same number. */
export const MAX_UNSYNCED = 500
/** A till stops billing this long after its last successful renewal (D2392). The server flags a bill printed later than that. */
export const MAX_OFFLINE_MS = 12 * 3600_000
/** The `prevHash` of a lease's first journal entry. */
export const GENESIS = '0'.repeat(64)

/** One order line, after a combo is expanded. `ratePaise` is the menu rate; `billLines` are what is printed. */
export type EntryLine = {
  menuItemId: string; variantId: string | null; comboId: string | null; name: string; detail: string | null; qty: number; ratePaise: number; hsnSac: string
  taxTemplateId: string; financeItemId: string | null; stationId: string; modifiers: { groupId: string; modifierId: string; name: string; deltaPaise: number }[]
  comboGroup: string | null; billLines: { qty: number; ratePaise: number; taxablePaise: number; menuAmountPaise: number; discountPaise: number }[]; itemRev: number
}
export type ChainEntry = {
  id: string; seq: number; issuedAt: string; packHash: string; channel: 'dine_in' | 'takeaway'; tableId: string | null; localToken: number; discountBp: number
  lines: EntryLine[]
  tenders: { method: 'cash' | 'upi' | 'card'; amountPaise: number; changePaise: number; reference: string | null }[]
  totals: { netPaise: number; taxPaise: number; roundingPaise: number; totalPaise: number; discountPaise: number }
  taxes: { templateId: string; component: string; rateBp: number; taxablePaise: number; taxPaise: number }[]
  pricesIncludeTax: boolean; copies: number
}

/** SHA-256 over the entry, field by field in a fixed order. `copies` is left out, because a reprint changes it. */
export function chainHash(prevHash: string, e: ChainEntry): string {
  // shortcut: detects casual edits only; whoever controls the PC can rebuild the chain. A hardware signer would be needed for more.
  return createHash('sha256').update(prevHash + '\n' + JSON.stringify([
    e.id, e.seq, e.issuedAt, e.packHash, e.channel, e.tableId, e.localToken, e.discountBp,
    e.lines.map((l) => [l.menuItemId, l.variantId, l.comboId, l.name, l.detail, l.qty, l.ratePaise, l.hsnSac, l.taxTemplateId, l.financeItemId, l.stationId,
      l.modifiers.map((m) => [m.groupId, m.modifierId, m.name, m.deltaPaise]), l.comboGroup, l.billLines.map((b) => [b.qty, b.ratePaise, b.taxablePaise, b.menuAmountPaise, b.discountPaise]), l.itemRev]),
    e.tenders.map((t) => [t.method, t.amountPaise, t.changePaise, t.reference]),
    [e.totals.netPaise, e.totals.taxPaise, e.totals.roundingPaise, e.totals.totalPaise, e.totals.discountPaise],
    e.taxes.map((t) => [t.templateId, t.component, t.rateBp, t.taxablePaise, t.taxPaise]),
    e.pricesIncludeTax,
  ])).digest('hex')
}

/** A Luhn-valid card number, also one written in groups (D1513). */
export function looksLikeCard(text: string): boolean {
  for (const run of text.replace(/[-/_ ]/g, '').match(/\d{13,19}/g) ?? []) {
    let sum = 0
    for (let i = 0; i < run.length; i++) {
      let d = Number(run[run.length - 1 - i])
      if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9 }
      sum += d
    }
    if (sum % 10 === 0) return true
  }
  return false
}

const within = (n: number, lo: number, hi = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= lo && n <= hi
/** Text the database can hold: no NUL and no half of a surrogate pair. */
const storable = (s: string) => !s.includes('\u0000') && !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)
const sum = <T>(list: T[], of: (x: T) => number) => list.reduce((n, x) => n + of(x), 0)

// The shape the server's schema asks for: exactly these keys, ids it reads as UUIDs, lists it takes.
// Either case, except the all-F UUID, which the server reads in small letters only.
const UUID = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|0{8}-0{4}-0{4}-0{4}-0{12}|f{8}-f{4}-f{4}-f{4}-f{12})$/
const HEX = /^[0-9a-f]{64}$/
const uuid = (v: unknown) => typeof v === 'string' && UUID.test(v)
const maybeUuid = (v: unknown) => v === null || uuid(v)
const word = (v: unknown, max = 1000) => typeof v === 'string' && v.length <= max && storable(v)
const keys = (v: unknown, want: string, also = ''): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const need = want.split(' ')
  const own = Object.keys(v)
  return need.every((k) => own.includes(k)) && own.every((k) => need.includes(k) || also.split(' ').includes(k))
}
// `Array.from`, so a hole is looked at: `every` skips it, and JSON writes it as null.
const list = (v: unknown, max: number, of: (x: unknown) => boolean) => Array.isArray(v) && v.length <= max && Array.from(v).every(of)

const lineShape = (l: unknown) => keys(l, 'menuItemId variantId comboId name detail qty ratePaise hsnSac taxTemplateId financeItemId stationId modifiers comboGroup billLines itemRev')
  && uuid(l.menuItemId) && maybeUuid(l.variantId) && maybeUuid(l.comboId) && maybeUuid(l.comboGroup) && uuid(l.taxTemplateId) && maybeUuid(l.financeItemId) && uuid(l.stationId)
  && word(l.name) && (l.detail === null || word(l.detail)) && word(l.hsnSac)
  && list(l.modifiers, 20, (x) => keys(x, 'groupId modifierId name deltaPaise') && uuid(x.groupId) && uuid(x.modifierId) && word(x.name))
  && list(l.billLines, 2, (x) => keys(x, 'qty ratePaise taxablePaise menuAmountPaise discountPaise'))
const taxShape = (x: unknown) => keys(x, 'templateId component rateBp taxablePaise taxPaise') && uuid(x.templateId) && ['cgst', 'sgst', 'utgst', 'igst', 'cess', 'other'].includes(x.component as string)
const tenderShape = (x: unknown) => keys(x, 'method amountPaise changePaise reference') && ['cash', 'upi', 'card'].includes(x.method as string) && (x.reference === null || typeof x.reference === 'string')

function shaped(e: unknown): boolean {
  // `prevHash` and `hash` are added after the till's check, and are there when the server checks.
  return keys(e, 'id seq issuedAt packHash channel tableId localToken discountBp lines tenders totals taxes pricesIncludeTax copies', 'prevHash hash')
    && ['prevHash', 'hash'].every((k) => !(k in e) || HEX.test(String(e[k])))
    && uuid(e.id) && typeof e.packHash === 'string' && HEX.test(e.packHash) && (e.channel === 'dine_in' || e.channel === 'takeaway') && maybeUuid(e.tableId)
    && typeof e.issuedAt === 'string' && typeof e.pricesIncludeTax === 'boolean' && keys(e.totals, 'netPaise taxPaise roundingPaise totalPaise discountPaise')
    && list(e.lines, 100, lineShape) && list(e.taxes, 400, taxShape)
}

/** A time exactly as `toISOString` writes it, of a day that exists, with a year of four digits. PostgreSQL has no year 0. */
const readTime = (s: string) => /^[0-9]{4}-/.test(s) && !s.startsWith('0000') && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s

/**
 * Every rule the database or the books enforce on an offline bill, or null. The till asks before it prints and the
 * server asks again, so no printed bill can be one that would stop the queue for good (D2380b).
 */
export function entryProblem(e: ChainEntry): null | 'bad_tender' | 'tender_mismatch' | 'bad_state' {
  if (!shaped(e)) return 'bad_state'
  if (!list(e.tenders, 4, tenderShape)) return 'bad_tender'
  const t = e.totals
  const lineOk = (l: EntryLine) => storable(l.name) && within(l.name.trim().length, 1) && l.name.length <= 140 && (l.detail === null || (l.detail.length <= 700 && storable(l.detail)))
    && /^[0-9]{4,8}$/.test(l.hsnSac) && within(l.qty, 1, 99) && within(l.ratePaise, 0, 100_000_000) && within(l.itemRev, 0, 2_147_483_647)
    && l.modifiers.length <= 20 && l.modifiers.every((m) => storable(m.name) && within(m.deltaPaise, 0))
    && within(l.billLines.length, 1, 2) && sum(l.billLines, (b) => b.qty) === l.qty
    && l.billLines.every((b) => within(b.qty, 1, 99) && within(b.ratePaise, 0) && within(b.menuAmountPaise, 0) && within(b.discountPaise, 0) && b.taxablePaise === b.qty * b.ratePaise)
  const taxOk = (x: ChainEntry['taxes'][number]) => within(x.rateBp, 0, 10_000) && within(x.taxablePaise, 0) && within(x.taxPaise, 0)
  if (!(readTime(e.issuedAt)
    && within(e.seq, 1, 999_999) && within(e.localToken, 1, 9999) && within(e.discountBp, 0, 10_000) && within(e.copies, 0, 5)
    && (e.tableId !== null) === (e.channel === 'dine_in') && within(e.lines.length, 1, 100) && e.lines.every(lineOk) && e.taxes.every(taxOk)
    && within(t.netPaise, 0) && within(t.taxPaise, 0) && within(t.roundingPaise, -100, 100) && within(t.totalPaise, 1, 100_000_000) && within(t.discountPaise, 0)
    && sum(e.lines, (l) => sum(l.billLines, (b) => b.taxablePaise)) === t.netPaise && sum(e.taxes, (x) => x.taxPaise) === t.taxPaise
    && sum(e.lines, (l) => sum(l.billLines, (b) => b.discountPaise)) === t.discountPaise && t.netPaise + t.taxPaise + t.roundingPaise === t.totalPaise)) return 'bad_state'

  const seen = new Set<string>()
  for (const [i, x] of e.tenders.entries()) {
    if (!within(x.amountPaise, 1, 1_000_000_000) || !within(x.changePaise, 0)) return 'bad_tender'
    // D1513: change only on cash, only on the last payment, and less than it.
    if (x.changePaise > 0 && (x.method !== 'cash' || i !== e.tenders.length - 1 || x.changePaise >= x.amountPaise)) return 'bad_tender'
    if (x.method === 'cash' ? x.reference !== null : !/^[A-Za-z0-9/_-]{4,40}$/.test(x.reference ?? '')) return 'bad_tender'
    if (x.reference === null) continue
    if (seen.has(x.method + ' ' + x.reference)) return 'bad_tender'
    seen.add(x.method + ' ' + x.reference)
  }
  if (!within(e.tenders.length, 1, 4)) return 'bad_tender'
  return sum(e.tenders, (x) => x.amountPaise - x.changePaise) === t.totalPaise ? null : 'tender_mismatch'
}
