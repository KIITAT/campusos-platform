import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import * as z from 'zod'
import * as wf from '@campusos/db/workflow'
import { ticked } from '@campusos/module-framework'
import { accounts, budgets, entries, fiscalYears, lines, settings } from '../schema'
import { FinanceError, named, requireConfigure, requireRead, type Actor, type Tx, withoutNestedLoops } from './core'
import { parseDecimal } from './numbers'
import { accountFor, postWithin, reverseWithin } from './operations'

/**
 * The institution's settings, and its fiscal years.
 *
 * A fiscal year is created the first time anything is dated in it, from the
 * month the institution's year starts -- April for an Indian college, so the
 * year that starts in April 2026 is "2026-27" -- and closed once, after it has
 * ended, by carrying its income and expenditure to retained surplus.
 */

export type Settings = typeof settings.$inferSelect

const DEFAULTS = {
  baseCurrency: 'INR',
  fiscalYearStartMonth: 4,
  timeZone: 'Asia/Kolkata',
  legalName: null,
  address: null,
  gstin: null,
  stateCode: null,
  pan: null,
  tan: null,
  gstScheme: 'regular' as const,
  gstFiling: 'monthly' as const,
  compositionRateBp: null,
  roundInvoices: true,
  stockValuation: 'moving_average' as const,
  allowNegativeStock: false,
  overReceiptBp: 0,
  blockExpiredBatches: true,
}

export async function settingsWithin(tx: Tx, institutionId: string): Promise<Settings> {
  const [row] = await tx.select().from(settings).where(eq(settings.institutionId, institutionId))
  return row ?? { institutionId, ...DEFAULTS, updatedAt: new Date(0) }
}

/** Today, in the institution's own zone. */
export async function localToday(tx: Tx, institutionId: string): Promise<string> {
  const s = await settingsWithin(tx, institutionId)
  const res = await tx.execute(sql`select (now() at time zone ${s.timeZone})::date::text as day`)
  return String((res.rows[0] as { day: string }).day)
}

/**
 * One lock per institution, held to the end of the transaction: whoever makes a year takes it shared, whoever saves
 * the settings takes it alone. Without it a year made under the old start month outlives the change (NEW-2565).
 */
const yearsKey = (institutionId: string) => sql`hashtextextended(${'finance.years:' + institutionId}, 0)`

/**
 * The base currency and the start month may still change until something is posted (NEW-2642). Whatever numbers a
 * document, turns it into the base currency or posts it then holds the settings to the end of its transaction: a save
 * cannot pass "nothing is posted" beside it, and it reads what a save under way left. After the first entry both are
 * fixed and nothing is locked. Waiting cannot deadlock on the audit chain: its lock is taken at commit.
 */
export async function holdSettings(tx: Tx, institutionId: string) {
  await tx.execute(sql`
    select case when not exists (select 1 from finance_journal_entries where institution_id = ${institutionId})
                then pg_advisory_xact_lock_shared(${yearsKey(institutionId)}) end`)
}

const optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v === '' ? undefined : v))

export const updateSettingsSchema = z
  .object({
    baseCurrency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    fiscalYearStartMonth: z.coerce.number().int().min(1).max(12).optional(),
    timeZone: optional(64),
    legalName: optional(200),
    address: optional(500),
    gstin: optional(15).transform((v) => v?.toUpperCase()),
    stateCode: optional(2),
    pan: optional(10).transform((v) => v?.toUpperCase()),
    tan: optional(10).transform((v) => v?.toUpperCase()),
    roundInvoices: z.preprocess(ticked, z.boolean()).optional(),
    stockValuation: z.enum(['moving_average', 'fifo']).optional(),
    allowNegativeStock: z.preprocess(ticked, z.boolean()).optional(),
    overReceiptPercent: z.coerce.number().min(0).max(100).optional(),
    blockExpiredBatches: z.preprocess(ticked, z.boolean()).optional(),
    gstScheme: z.enum(['regular', 'composition']).optional(),
    gstFiling: z.enum(['monthly', 'quarterly']).optional(),
    /** A percentage such as `1` or `0.5`; kept as basis points. */
    compositionRate: optional(8),
  })
  .meta({ id: 'FinanceSettings' })

export async function getSettings(actor: Actor) {
  const tenant = requireRead(actor)
  return withTenant(tenant, (tx) => settingsWithin(tx, tenant))
}

/**
 * Change how the books are kept. The base currency and the start of the year
 * are fixed once anything has been posted: every figure already in the books
 * is in that currency and belongs to those years.
 */
export async function updateSettings(actor: Actor, input: unknown) {
  const tenant = requireConfigure(actor)
  const data = updateSettingsSchema.parse(input)

  return withTenant(tenant, (tx) =>
    named(async () => {
      // Before the settings are read: a second save must not write back the month this one replaces.
      await tx.execute(sql`select pg_advisory_xact_lock(${yearsKey(tenant)})`)
      const current = await settingsWithin(tx, tenant)
      const posted = (await tx.select({ id: entries.id }).from(entries).limit(1)).length > 0
      if (posted && data.baseCurrency && data.baseCurrency !== current.baseCurrency) {
        throw new FinanceError(409, 'base_currency_fixed', 'the base currency is fixed once anything is posted')
      }
      if (posted && data.fiscalYearStartMonth && data.fiscalYearStartMonth !== current.fiscalYearStartMonth) {
        throw new FinanceError(409, 'fiscal_year_fixed', 'the start of the fiscal year is fixed once anything is posted')
      }
      if (data.timeZone) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: data.timeZone })
        } catch {
          throw new FinanceError(400, 'time_zone', 'that is not a time zone')
        }
      }
      if (data.gstin && data.stateCode && data.gstin.slice(0, 2) !== data.stateCode) {
        throw new FinanceError(400, 'state_mismatch', 'a GSTIN begins with its state code')
      }

      const gstScheme = data.gstScheme ?? current.gstScheme
      const gstFiling = data.gstFiling ?? current.gstFiling
      let compositionRateBp = current.compositionRateBp
      if (data.compositionRate !== undefined) {
        compositionRateBp = parseDecimal(data.compositionRate, 2)
        if (compositionRateBp === null) throw new FinanceError(400, 'composition_rate', 'a composition rate is a percentage such as 1 or 0.5')
      }
      if (gstScheme !== 'composition') compositionRateBp = null
      else if (compositionRateBp === null) {
        throw new FinanceError(400, 'composition_rate', 'a composition dealer gives its tax rate (for example 1%)')
      }

      const values = {
        baseCurrency: data.baseCurrency ?? current.baseCurrency,
        fiscalYearStartMonth: data.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
        timeZone: data.timeZone ?? current.timeZone,
        legalName: data.legalName ?? current.legalName,
        address: data.address ?? current.address,
        gstin: data.gstin ?? current.gstin,
        stateCode: data.stateCode ?? current.stateCode ?? data.gstin?.slice(0, 2) ?? null,
        pan: data.pan ?? current.pan,
        tan: data.tan ?? current.tan,
        roundInvoices: data.roundInvoices ?? current.roundInvoices,
        stockValuation: data.stockValuation ?? current.stockValuation,
        allowNegativeStock: data.allowNegativeStock ?? current.allowNegativeStock,
        overReceiptBp:
          data.overReceiptPercent !== undefined ? Math.round(data.overReceiptPercent * 100) : current.overReceiptBp,
        blockExpiredBatches: data.blockExpiredBatches ?? current.blockExpiredBatches,
        gstScheme,
        gstFiling,
        compositionRateBp,
        updatedAt: new Date(),
      }
      await tx
        .insert(settings)
        .values({ institutionId: tenant, ...values })
        .onConflictDoUpdate({ target: settings.institutionId, set: values })
      // NEW-2565: open years that are exactly years of the old month were made by the software, under a month the
      // institution has now replaced; nothing is posted in them (checked above). Any other year was put in by hand.
      let removedYears: string[] = []
      if (values.fiscalYearStartMonth !== current.fiscalYearStartMonth) {
        const stale = (await tx.select().from(fiscalYears).where(eq(fiscalYears.status, 'open'))).filter((y) => {
          const b = fiscalBounds(current.fiscalYearStartMonth, y.startsOn)
          return b.startsOn === y.startsOn && b.endsOn === y.endsOn
        })
        if (stale.length > 0) await tx.delete(fiscalYears).where(inArray(fiscalYears.id, stale.map((y) => y.id)))
        removedYears = stale.map((y) => `${y.startsOn}..${y.endsOn}`)
      }
      await audit(tx, {
        institutionId: tenant,
        actorId: actor.id,
        actorEmail: actor.email ?? null,
        moduleId: 'finance',
        action: 'settings.updated',
        entity: 'finance_settings',
        entityId: tenant,
        reason: 'settings changed',
        detail: (removedYears.length > 0 ? { ...data, removedYears } : data) as Record<string, unknown>,
      })
      if (gstScheme !== current.gstScheme || gstFiling !== current.gstFiling || compositionRateBp !== current.compositionRateBp) {
        await audit(tx, {
          institutionId: tenant,
          actorId: actor.id,
          actorEmail: actor.email ?? null,
          moduleId: 'finance',
          action: 'settings.gst_registration',
          entity: 'finance_settings',
          entityId: tenant,
          reason: 'GST scheme or filing frequency changed',
          detail: {
            before: { scheme: current.gstScheme, filing: current.gstFiling, rateBp: current.compositionRateBp },
            after: { scheme: gstScheme, filing: gstFiling, rateBp: compositionRateBp },
          },
        })
      }
      // NEW-2641: a budget is kept by the year it starts in, so a new start month moves the dates it covers.
      const moved = values.fiscalYearStartMonth === current.fiscalYearStartMonth
        ? []
        : (await tx.selectDistinct({ year: budgets.year }).from(budgets).orderBy(budgets.year)).map(({ year }) => {
            const b = fiscalBounds(values.fiscalYearStartMonth, `${year}-${String(values.fiscalYearStartMonth).padStart(2, '0')}-01`)
            return `the budget for ${year} now covers ${b.startsOn} to ${b.endsOn}`
          })
      return { notice: moved.length > 0 ? `Settings saved. Check your budgets: ${moved.join('; ')}.` : 'Settings saved.' }
    }),
  )
}

// --- fiscal years ---------------------------------------------------------------

/** The year a date falls in, by the start month: its first and last day and its name. */
export function fiscalBounds(startMonth: number, isoDate: string) {
  const [y, m] = isoDate.split('-').map(Number) as [number, number]
  const startYear = m >= startMonth ? y : y - 1
  const startsOn = `${startYear}-${String(startMonth).padStart(2, '0')}-01`
  const end = new Date(Date.UTC(startYear + 1, startMonth - 1, 0))
  const endsOn = end.toISOString().slice(0, 10)
  const label =
    startMonth === 1 ? String(startYear) : `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`
  const short =
    startMonth === 1
      ? String(startYear % 100).padStart(2, '0')
      : `${String(startYear % 100).padStart(2, '0')}${String((startYear + 1) % 100).padStart(2, '0')}`
  return { startYear, startsOn, endsOn, label, short }
}

export type FiscalYear = typeof fiscalYears.$inferSelect

/** A year's name is unique, and a hand-made one may hold it (NEW-2567). It is printed in {FY} numbers, so GST Rule 46 characters only. */
function freeLabel(label: string, rows: { label: string }[]) {
  const taken = new Set(rows.map((r) => r.label))
  let free = label
  for (let n = 2; taken.has(free); n++) free = `${label}-${n}`
  return free
}

/**
 * The institution's year a date falls in, as its row has it, or as the start month would make it. Reads only: a date
 * that no year can cover is no error here.
 */
export async function ownYearOf(tx: Tx, institutionId: string, isoDate: string): Promise<{ startsOn: string; endsOn: string }> {
  const [row] = await tx.select().from(fiscalYears).where(and(lte(fiscalYears.startsOn, isoDate), gte(fiscalYears.endsOn, isoDate)))
  return row ?? fiscalBounds((await settingsWithin(tx, institutionId)).fiscalYearStartMonth, isoDate)
}

/**
 * The fiscal year a date falls in, made if it does not exist yet.
 *
 * A year the institution set up by hand -- a long first year, say -- is
 * found by its dates rather than recomputed.
 */
export async function fiscalYearOf(tx: Tx, institutionId: string, isoDate: string): Promise<FiscalYear> {
  const find = async () => {
    const [row] = await tx
      .select()
      .from(fiscalYears)
      .where(and(lte(fiscalYears.startsOn, isoDate), gte(fiscalYears.endsOn, isoDate)))
    return row
  }
  const found = await find()
  if (found) return found
  // Waits for a save of the settings under way, then looks again and reads the month it left.
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${yearsKey(institutionId)})`)
  const meanwhile = await find()
  if (meanwhile) return meanwhile
  const s = await settingsWithin(tx, institutionId)
  const b = fiscalBounds(s.fiscalYearStartMonth, isoDate)
  const label = freeLabel(b.label, await tx.select({ label: fiscalYears.label }).from(fiscalYears))
  await tx
    .insert(fiscalYears)
    .values({ institutionId, label, startsOn: b.startsOn, endsOn: b.endsOn })
    .onConflictDoNothing()
  const made = await find()
  if (!made) {
    // A hand-made year overlaps where this one would go without covering the
    // date: the institution's years have a gap, which is theirs to fix.
    throw new FinanceError(409, 'no_fiscal_year', `no fiscal year covers ${isoDate}`)
  }
  return made
}

/**
 * For what does not post: a date no year can be made for is no error to it (NEW-2640). Today is such a date when a
 * year put in by hand, or a wrong one, overlaps where its year would go without covering it.
 */
export async function ifThereIsAYear<T>(made: Promise<T>): Promise<T | undefined> {
  return made.catch((e: unknown) => {
    if (e instanceof FinanceError && e.code === 'no_fiscal_year') return undefined
    throw e
  })
}

/** For each month that holds entries no fiscal year covers: the first and the last such day. */
async function daysWithoutYear(tx: Tx) {
  const res = await tx.execute(sql`
    select min(b.posting_date)::text as day, max(b.posting_date)::text as last from finance_daily_balances b
     where not exists (select 1 from finance_fiscal_years y where b.posting_date between y.starts_on and y.ends_on)
     group by date_trunc('month', b.posting_date) order by 1`)
  return res.rows as { day: string; last: string }[]
}

/**
 * NEW-2149: entries posted straight into a year no document ever numbered leave it without a row, and only a
 * year with a row can be closed. Made by the close command, never by looking (NEW-2240). A date in a gap
 * between hand-made years stays without one.
 */
async function makeYearsOfEntries(tx: Tx, institutionId: string) {
  for (const { day } of await daysWithoutYear(tx)) {
    await ifThereIsAYear(fiscalYearOf(tx, institutionId, day))
  }
}

/** The institution's financial year covering `today` and the one before it, by their dates (a hand-made long year included); a year it does not have is left out. Reads only: looking makes no year (NEW-1885). */
export async function fiscalYearsAround(actor: Actor, today: string) {
  const tenant = requireRead(actor)
  return withTenant(tenant, async (tx) => {
    const span = (y: FiscalYear) => ({ startsOn: y.startsOn, endsOn: y.endsOn })
    const covering = async (day: string) => {
      const [row] = await tx.select().from(fiscalYears).where(and(lte(fiscalYears.startsOn, day), gte(fiscalYears.endsOn, day)))
      return row
    }
    const current = await covering(today)
    const start = current?.startsOn ?? fiscalBounds((await settingsWithin(tx, tenant)).fiscalYearStartMonth, today).startsOn
    const last = await covering(new Date(Date.parse(`${start}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)) // locale-ok: the day before a given date, not today
    return { current: current && span(current), last: last && span(last) }
  })
}

/** The calendar year a date's fiscal year starts in: what budgets are kept by. */
export async function fiscalYearStart(tx: Tx, institutionId: string, isoDate: string): Promise<number> {
  const fy = await fiscalYearOf(tx, institutionId, isoDate)
  return Number(fy.startsOn.slice(0, 4))
}

/** The short form of a year's name, for document numbers: 2627. */
export async function fiscalShort(tx: Tx, institutionId: string, isoDate: string) {
  await holdSettings(tx, institutionId)
  const fy = await fiscalYearOf(tx, institutionId, isoDate)
  const startYear = Number(fy.startsOn.slice(0, 4))
  const endYear = Number(fy.endsOn.slice(0, 4))
  const short =
    startYear === endYear
      ? String(startYear % 100).padStart(2, '0')
      : `${String(startYear % 100).padStart(2, '0')}${String(endYear % 100).padStart(2, '0')}`
  return { label: fy.label, short }
}

/**
 * The years with a row, and as open years with no id the ones that hold entries and have none, so the year-end
 * form offers them; only closing one writes its row (NEW-2240). One that would overlap a hand-made year is left
 * out, as closing could not make it.
 */
export async function listFiscalYears(actor: Actor) {
  const tenant = requireRead(actor)
  return withTenant(tenant, async (tx) => {
    await ifThereIsAYear(fiscalYearOf(tx, tenant, await localToday(tx, tenant)))
    const rows = await tx.select().from(fiscalYears)
    const { fiscalYearStartMonth } = await settingsWithin(tx, tenant)
    const missing = new Map<string, ReturnType<typeof fiscalBounds>>()
    for (const { day } of await daysWithoutYear(tx)) {
      const b = fiscalBounds(fiscalYearStartMonth, day)
      if (!rows.some((y) => y.startsOn <= b.endsOn && y.endsOn >= b.startsOn)) missing.set(b.startsOn, b)
    }
    const unmade = [...missing.values()].map((b) => ({
      id: null, institutionId: tenant, label: freeLabel(b.label, rows), startsOn: b.startsOn, endsOn: b.endsOn,
      status: 'open' as const, closedAt: null, closedBy: null, closingEntryId: null, reopenedReason: null,
    }))
    return [...rows, ...unmade].sort((a, b) => a.startsOn.localeCompare(b.startsOn))
  })
}

/** The first and last day of the entries no year covers and none can be made for: a gap beside a year put in by hand. */
export async function entriesOutsideYears(actor: Actor) {
  const tenant = requireRead(actor)
  return withTenant(tenant, async (tx) => {
    const rows = await tx.select().from(fiscalYears)
    const { fiscalYearStartMonth } = await settingsWithin(tx, tenant)
    const outside = (await daysWithoutYear(tx)).filter(({ day }) => {
      const b = fiscalBounds(fiscalYearStartMonth, day)
      return rows.some((y) => y.startsOn <= b.endsOn && y.endsOn >= b.startsOn)
    })
    return outside.length > 0 ? { from: outside[0]!.day, to: outside.at(-1)!.last } : null
  })
}

/** A year is named by its first day; its name alone is still taken, from a caller that knows no other. */
const yearSchema = z
  .object({ label: z.string().trim().min(4).max(20).optional(), startsOn: z.iso.date().optional() })
  .refine((y) => y.label || y.startsOn, 'give the startsOn date or the label of the year')
const reopenYearSchema = z.object({ label: z.string().trim().min(4).max(20), reason: z.string().trim().min(5).max(500) })

/** Income and expenditure for a year, per account and fund, leaving out any closing of it. */
async function resultForYear(tx: Tx, fy: FiscalYear) {
  const rows = await withoutNestedLoops(tx, () => tx
    .select({
      accountId: lines.accountId,
      type: accounts.type,
      fundId: lines.fundId,
      debit: sql<number>`sum(${lines.debitPaise})::bigint`,
      credit: sql<number>`sum(${lines.creditPaise})::bigint`,
    })
    .from(lines)
    .innerJoin(entries, eq(entries.id, lines.entryId))
    .innerJoin(accounts, eq(accounts.id, lines.accountId))
    .where(
      and(
        gte(entries.postingDate, fy.startsOn),
        lte(entries.postingDate, fy.endsOn),
        sql`${accounts.type} in ('income', 'expense')`,
        // A list the index on the lines takes, or every institution's lines are read (NEW-2141).
        sql`${lines.accountId} = any(array(select id from finance_accounts where type in ('income', 'expense')))`,
        sql`${entries.sourceRef} not like 'year-close:%'`,
        // The outer row by name: inside the subquery, a Drizzle column would mean c's own.
        sql`not exists (select 1 from finance_journal_entries c where c.id = finance_journal_entries.reversal_of and c.source_ref like 'year-close:%')`,
      ),
    )
    .groupBy(lines.accountId, accounts.type, lines.fundId))
  return rows.map((r) => ({ ...r, net: Number(r.debit) - Number(r.credit) }))
}

/**
 * Close a fiscal year.
 *
 * Its income and expenditure are carried to retained surplus by one entry on
 * the year's last day -- per fund, so a grant's unspent balance stays the
 * grant's -- and then the year is marked closed, which the database reads on
 * every posting from then on. Refused before the year has ended.
 */
export async function closeFiscalYear(actor: Actor, input: unknown) {
  const tenant = requireConfigure(actor)
  const { label, startsOn } = yearSchema.parse(input)

  return withTenant(tenant, (tx) =>
    named(async () => {
      await makeYearsOfEntries(tx, tenant)
      const named = startsOn ? eq(fiscalYears.startsOn, startsOn) : eq(fiscalYears.label, label!)
      const [fy] = await tx.select().from(fiscalYears).where(named).for('update')
      if (!fy) throw new FinanceError(404, 'no_such_year', 'no such fiscal year')
      if (fy.status === 'closed') throw new FinanceError(409, 'already_closed', 'that year is already closed')
      if (fy.endsOn >= (await localToday(tx, tenant))) {
        throw new FinanceError(409, 'year_not_over', 'that year has not ended yet')
      }

      const result = (await resultForYear(tx, fy)).filter((r) => r.net !== 0)
      let closingEntryId: string | null = null
      if (result.length > 0) {
        const surplus = await accountFor(tx, tenant, 'retained_surplus')
        const byFund = new Map<string | null, number>()
        const entryLines: Record<string, unknown>[] = []
        for (const r of result) {
          // Each income and expense account is brought to nil for the year.
          entryLines.push({
            accountId: r.accountId,
            debitPaise: r.net < 0 ? -r.net : 0,
            creditPaise: r.net > 0 ? r.net : 0,
            fundId: r.fundId,
            memo: 'closed to retained surplus',
          })
          byFund.set(r.fundId, (byFund.get(r.fundId) ?? 0) + r.net)
        }
        for (const [fundId, net] of byFund) {
          if (net === 0) continue
          // Debits exceeding credits is a deficit, which reduces the surplus.
          entryLines.push({
            accountId: surplus,
            debitPaise: net > 0 ? net : 0,
            creditPaise: net < 0 ? -net : 0,
            fundId,
            memo: net < 0 ? 'surplus for the year' : 'deficit for the year',
          })
        }
        const posted = await postWithin(tx, tenant, actor.id, {
          postingDate: fy.endsOn,
          memo: `Fiscal year ${fy.label} closed`,
          sourceModule: 'finance',
          sourceRef: `year-close:${fy.label}:${Date.now()}`,
          lines: entryLines,
        })
        closingEntryId = posted.id
      }

      await tx
        .update(fiscalYears)
        .set({ status: 'closed', closedAt: new Date(), closedBy: actor.id, closingEntryId, reopenedReason: null })
        .where(eq(fiscalYears.id, fy.id))
      await audit(tx, {
        institutionId: tenant,
        actorId: actor.id,
        actorEmail: actor.email ?? null,
        moduleId: 'finance',
        action: 'year.closed',
        entity: 'finance_fiscal_years',
        entityId: fy.id,
        reason: `${fy.label} closed`,
      })
      return { id: fy.id, notice: `${fy.label} is closed. Its result was carried to retained surplus.` }
    }),
  )
}

/** Open a closed year again: the closing entry is reversed, and the reason stays. */
export async function reopenFiscalYear(actor: Actor, input: unknown) {
  const tenant = requireConfigure(actor)
  const { label, reason } = reopenYearSchema.parse(input)

  return withTenant(tenant, (tx) =>
    named(async () => {
      const [fy] = await tx.select().from(fiscalYears).where(eq(fiscalYears.label, label)).for('update')
      if (!fy) throw new FinanceError(404, 'no_such_year', 'no such fiscal year')
      if (fy.status !== 'closed') throw new FinanceError(409, 'not_closed', 'that year is not closed')
      if (
        (await tx
          .select({ id: fiscalYears.id })
          .from(fiscalYears)
          .where(and(eq(fiscalYears.status, 'closed'), gte(fiscalYears.startsOn, fy.endsOn)))).length > 0
      ) {
        throw new FinanceError(409, 'later_year_closed', 'a later year is closed; reopen that one first')
      }
      // Another person approves it first (P2-01, P1-04 D8); one administrator on their own, on the trail.
      const g = await wf.gate(tx, tenant, actor, {
        docType: 'fiscal_year_reopen', docId: fy.id, amountPaise: 0, payload: { label, reason },
        title: `Reopen ${fy.label}`, link: '/m/finance/years',
      })
      if (!g.go) {
        return { id: fy.id, requested: true, requestId: g.requestId, notice: 'Reopening requested. It needs approval before the year opens again.' }
      }
      await tx
        .update(fiscalYears)
        .set({ status: 'open', closedAt: null, closedBy: null, reopenedReason: reason })
        .where(eq(fiscalYears.id, fy.id))
      if (fy.closingEntryId) {
        await reverseWithin(tx, tenant, actor.id, fy.closingEntryId, `year reopened: ${reason}`, fy.endsOn)
        await tx.update(fiscalYears).set({ closingEntryId: null }).where(eq(fiscalYears.id, fy.id))
      }
      await audit(tx, {
        institutionId: tenant,
        actorId: actor.id,
        actorEmail: actor.email ?? null,
        moduleId: 'finance',
        action: 'year.reopened',
        entity: 'finance_fiscal_years',
        entityId: fy.id,
        reason,
        detail: g.requestId ? { requestId: g.requestId } : undefined,
      })
      if (g.requestId) await wf.markDone(tx, g.requestId)
      return { id: fy.id, notice: `${fy.label} is open again.` }
    }),
  )
}
