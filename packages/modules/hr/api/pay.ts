import { and, asc, desc, eq, gte, isNull, lte, sql } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import { postWithin } from '@campusos/module-finance/api'
import {
  gratuityPayouts,
  gratuityRules,
  gratuityValuations,
  payComponents,
  payrollArrears,
  payrollRuns,
  payrollSettings,
  payslips,
  ptSlabs,
  salaryAssignments,
  salaryStructureLines,
  salaryStructures,
  salaryWithholdings,
  staff,
  taxDeclarations,
  taxElections,
  taxPreviousEmployment,
  taxRegimes,
  taxSlabs,
  taxSurcharges,
} from '../schema'
import {
  HrError,
  MODULE,
  isHr,
  requireAdmin,
  requireHr,
  shiftDays,
  tenantOf,
  type Actor,
  type Tx,
} from './guards'
import {
  annualTax,
  gratuityAmount,
  inForce,
  monthlyTax,
  monthsLeftInTaxYear,
  serviceYears,
  structureAmounts,
  taxYearOf,
  type Component,
  type Payslip,
  type ProrationBasis,
  type StructureLine,
} from './payroll'
import { estimateTds, figuresOf, type TaxHead, type TaxRecord } from './tds'
import {
  assignStructureSchema,
  createGratuityRuleSchema,
  createStructureSchema,
  createTaxRegimeSchema,
  electRegimeSchema,
  liftWithholdingSchema,
  payGratuitySchema,
  payrollSettingsSchema,
  releasePayslipSchema,
  setPreviousEmploymentSchema,
  setPtSlabsSchema,
  setStatutoryIdentitySchema,
  setTaxDeclarationsSchema,
  withholdSalarySchema,
} from './schemas'
import { indiaDay } from './clock'

/**
 * What feeds a payslip, beyond per-person pay components: salary structures,
 * income tax as the institution has entered it, gratuity, and salary held
 * back. The posting to the books is the same as it always was; this is only
 * about getting the figures right before they get there.
 */

const errCode = (e: unknown) =>
  (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code

// --- structures ------------------------------------------------------------

export async function createStructure(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = createStructureSchema.parse(input)
  try {
    structureAmounts(d.lines as StructureLine[], 1)
  } catch (e) {
    throw new HrError(400, 'bad_structure', (e as Error).message)
  }
  if (d.lines.filter((l) => l.calc === 'base').length !== 1) {
    throw new HrError(400, 'bad_structure', 'a structure has exactly one base line')
  }
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(salaryStructures)
      .values({ institutionId: tenant, code: d.code, name: d.name })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new HrError(409, 'exists', 'that structure code already exists')
    await tx.insert(salaryStructureLines).values(
      d.lines.map((l, i) => ({
        institutionId: tenant,
        structureId: row.id,
        seq: i + 1,
        code: l.code,
        label: l.label,
        kind: l.kind,
        calc: l.calc,
        amountPaise: l.amountPaise ?? null,
        percentBp: l.percentBp ?? null,
        of: l.of ?? null,
        taxable: l.taxable,
        wageClass: l.wageClass,
      })),
    )
    return { ...row, lines: d.lines.length }
  })
}

export async function listStructures(actor: Actor) {
  const tenant = requireHr(actor)
  return withTenant(tenant, async (tx) => {
    const rows = await tx.select().from(salaryStructures).orderBy(asc(salaryStructures.code))
    const lines = await tx.select().from(salaryStructureLines).orderBy(asc(salaryStructureLines.seq))
    const people = await tx
      .select({ structureId: salaryAssignments.structureId, n: sql<number>`count(*)::int` })
      .from(salaryAssignments)
      .where(isNull(salaryAssignments.effectiveTo))
      .groupBy(salaryAssignments.structureId)
    return rows.map((s) => ({
      ...s,
      lines: lines.filter((l) => l.structureId === s.id),
      people: people.find((p) => p.structureId === s.id)?.n ?? 0,
    }))
  })
}

/** Put somebody on a structure at a base, from a date, closing what they were on. */
export async function assignStructure(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = assignStructureSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [person] = await tx.select().from(staff).where(eq(staff.id, d.staffId))
    if (!person) throw new HrError(404, 'no_such_staff', 'no such staff record')
    const [structure] = await tx.select().from(salaryStructures).where(eq(salaryStructures.id, d.structureId))
    if (!structure) throw new HrError(404, 'no_such_structure', 'no such salary structure')
    const closeOn = shiftDays(d.effectiveFrom, -1)
    await tx
      .update(salaryAssignments)
      .set({ effectiveTo: closeOn })
      .where(
        and(
          eq(salaryAssignments.staffId, d.staffId),
          isNull(salaryAssignments.effectiveTo),
          lte(salaryAssignments.effectiveFrom, closeOn),
        ),
      )
    try {
      const [row] = await tx
        .insert(salaryAssignments)
        .values({
          institutionId: tenant,
          staffId: d.staffId,
          structureId: d.structureId,
          basePaise: d.base,
          effectiveFrom: d.effectiveFrom,
        })
        .returning()
      return row!
    } catch (e) {
      if (errCode(e) === '23P01') {
        throw new HrError(409, 'overlaps', 'that would put them on two structures at once')
      }
      throw e
    }
  })
}

/**
 * What somebody is paid in a month, before leave and extras: their structure's
 * lines at their base, with any per-person pay component of the same code
 * taking its place and any other one added. A per-person component is the
 * exception the institution made for them, so it wins.
 */
export async function payableComponents(
  tx: Tx,
  staffId: string,
  period: string,
): Promise<{ components: Component[]; taxablePaise: number }> {
  const assignments = await tx
    .select()
    .from(salaryAssignments)
    .where(eq(salaryAssignments.staffId, staffId))
  const current = assignments.find((a) => inForce(a, period))

  let fromStructure: (Component & { taxable: boolean })[] = []
  if (current) {
    const lines = await tx
      .select()
      .from(salaryStructureLines)
      .where(eq(salaryStructureLines.structureId, current.structureId))
      .orderBy(asc(salaryStructureLines.seq))
    fromStructure = structureAmounts(lines as StructureLine[], current.basePaise)
  }

  const personal = (await tx.select().from(payComponents).where(eq(payComponents.staffId, staffId)))
    .filter((c) => inForce(c, period))
    .map((c) => ({ code: c.code, label: c.label, kind: c.kind, amountPaise: c.amountPaise, taxable: true, wageClass: c.wageClass }))

  const byCode = new Map<string, Component & { taxable: boolean }>()
  for (const c of fromStructure) byCode.set(c.code, c)
  for (const c of personal) byCode.set(c.code, c)
  const all = [...byCode.values()]

  return {
    components: all.map((c) => ({ code: c.code, label: c.label, kind: c.kind, amountPaise: c.amountPaise, wageClass: c.wageClass, taxable: c.taxable })),
    taxablePaise: all.filter((c) => c.kind === 'earning' && c.taxable).reduce((n, c) => n + c.amountPaise, 0),
  }
}

// --- income tax ------------------------------------------------------------

export async function createTaxRegime(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = createTaxRegimeSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(taxRegimes)
      .values({
        institutionId: tenant,
        code: d.code,
        name: d.name,
        yearStartsMonth: d.yearStartsMonth,
        standardDeductionPaise: d.standardDeduction,
        cessBp: d.cessBp,
        rebateUpToPaise: d.rebateUpTo ?? null,
        rebateMaxPaise: d.rebateMax,
        rebateMarginalRelief: d.rebateMarginalRelief,
        allowsDeductions: d.allowsDeductions,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new HrError(409, 'exists', 'that regime code already exists')
    try {
      await tx.insert(taxSlabs).values(
        d.slabs.map((s) => ({
          institutionId: tenant,
          regimeId: row.id,
          fromPaise: s.from,
          toPaise: s.to ?? null,
          rateBp: s.rateBp,
        })),
      )
    } catch (e) {
      if (errCode(e) === '23P01' || errCode(e) === '23505') {
        throw new HrError(400, 'bad_slabs', 'two slabs cover the same income')
      }
      throw e
    }
    if (d.surcharges.length > 0) {
      if (new Set(d.surcharges.map((s) => s.above)).size !== d.surcharges.length) {
        throw new HrError(400, 'bad_surcharges', 'two surcharge bands start at the same income')
      }
      await tx.insert(taxSurcharges).values(
        d.surcharges.map((s) => ({ institutionId: tenant, regimeId: row.id, abovePaise: s.above, rateBp: s.rateBp })),
      )
    }
    return { ...row, slabs: d.slabs.length }
  })
}

export async function listTaxRegimes(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const rows = await tx.select().from(taxRegimes).orderBy(asc(taxRegimes.code))
    const slabs = await tx.select().from(taxSlabs).orderBy(asc(taxSlabs.fromPaise))
    const surcharges = await tx.select().from(taxSurcharges).orderBy(asc(taxSurcharges.abovePaise))
    return rows.map((r) => ({
      ...r,
      slabs: slabs.filter((s) => s.regimeId === r.id),
      surcharges: surcharges.filter((s) => s.regimeId === r.id),
    }))
  })
}

/** Choosing a regime for a tax year: HR for anybody, or the person for themselves. */
export async function electRegime(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  const d = electRegimeSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [person] = await tx.select().from(staff).where(eq(staff.id, d.staffId))
    if (!person) throw new HrError(404, 'no_such_staff', 'no such staff record')
    if (!isHr(actor.role) && person.userId !== actor.id) {
      throw new HrError(403, 'forbidden', 'not permitted')
    }
    const [row] = await tx
      .insert(taxElections)
      .values({ institutionId: tenant, staffId: d.staffId, regimeId: d.regimeId, taxYear: d.taxYear })
      .onConflictDoUpdate({
        target: [taxElections.staffId, taxElections.taxYear],
        set: { regimeId: d.regimeId },
      })
      .returning()
    return row!
  })
}

/**
 * This month's income-tax deduction, or nothing if they have chosen no regime
 * for the year. Projects the year at this month's taxable pay, subtracts what
 * earlier payslips in the year already deducted, and spreads the rest over the
 * months left.
 */
export async function taxDeduction(
  tx: Tx,
  staffId: string,
  period: string,
  taxableMonthlyPaise: number,
): Promise<Component | null> {
  const elections = await tx
    .select({ regime: taxRegimes, taxYear: taxElections.taxYear })
    .from(taxElections)
    .innerJoin(taxRegimes, eq(taxRegimes.id, taxElections.regimeId))
    .where(eq(taxElections.staffId, staffId))
  const election = elections.find(
    (e) => e.taxYear === taxYearOf(period, e.regime.yearStartsMonth),
  )
  if (!election) return null
  const r = election.regime
  const slabs = await tx.select().from(taxSlabs).where(eq(taxSlabs.regimeId, r.id))

  const annual = annualTax(taxableMonthlyPaise * 12, {
    standardDeductionPaise: r.standardDeductionPaise,
    cessBp: r.cessBp,
    rebateUpToPaise: r.rebateUpToPaise,
    slabs: slabs.map((s) => ({ fromPaise: s.fromPaise, toPaise: s.toPaise, rateBp: s.rateBp })),
  })

  const start = `${election.taxYear}-${String(r.yearStartsMonth).padStart(2, '0')}-01`
  const earlier = await tx
    .select({ lines: payslips.lines })
    .from(payslips)
    .where(and(eq(payslips.staffId, staffId), gte(payslips.period, start), sql`${payslips.period} < ${period}`))
  const already = earlier
    .flatMap((p) => p.lines as { code: string; appliedPaise: number }[])
    .filter((l) => l.code === 'income_tax')
    .reduce((n, l) => n + l.appliedPaise, 0)

  const amount = monthlyTax(annual, already, monthsLeftInTaxYear(period, r.yearStartsMonth))
  return amount > 0
    ? { code: 'income_tax', label: `Income tax (${r.code})`, kind: 'deduction', amountPaise: amount }
    : null
}

// --- gratuity --------------------------------------------------------------

/** One gratuity change at a time per institution: valuations and payouts both move the provision (P1-06d). */
export async function lockGratuity(tx: Tx, institutionId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(1213354066, hashtext(${`${institutionId}:gratuity`}::text))`)
}

/** The monthly wage a gratuity rule counts, from the components in force in the month of `to`. */
export async function gratuityWage(tx: Tx, staffId: string, wageCodes: string[], to: string): Promise<number> {
  const { components } = await payableComponents(tx, staffId, `${to.slice(0, 7)}-01`)
  return components.filter((c) => c.kind === 'earning' && wageCodes.includes(c.code)).reduce((n, c) => n + c.amountPaise, 0)
}

export async function createGratuityRule(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = createGratuityRuleSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(gratuityRules)
      .values({
        institutionId: tenant,
        code: d.code,
        name: d.name,
        minServiceYears: d.minServiceYears,
        daysPerYear: d.daysPerYear,
        divisorDays: d.divisorDays,
        wageCodes: d.wageCodes,
        roundUpMonths: d.roundUpMonths ?? null,
        maxPaise: d.max ?? null,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new HrError(409, 'exists', 'that rule code already exists')
    return row
  })
}

export async function listGratuityRules(actor: Actor) {
  const tenant = requireHr(actor)
  return withTenant(tenant, (tx) => tx.select().from(gratuityRules).orderBy(asc(gratuityRules.code)))
}

async function quote(tx: Tx, staffId: string, ruleId: string) {
  const [person] = await tx.select().from(staff).where(eq(staff.id, staffId))
  if (!person) throw new HrError(404, 'no_such_staff', 'no such staff record')
  const [rule] = await tx.select().from(gratuityRules).where(eq(gratuityRules.id, ruleId))
  if (!rule) throw new HrError(404, 'no_such_rule', 'no such gratuity rule')
  const to = person.leftOn ?? indiaDay()
  const wage = await gratuityWage(tx, person.id, rule.wageCodes, to)
  const years = serviceYears(person.joinedOn, to, rule.roundUpMonths)
  return {
    person,
    rule,
    serviceYears: years,
    monthlyWagePaise: wage,
    amountPaise: gratuityAmount(wage, years, rule),
    eligible: years >= rule.minServiceYears,
  }
}

/** What a gratuity would come to, today or on the leaving date, with the working. */
export async function gratuityQuote(actor: Actor, staffId: string, ruleId: string) {
  const tenant = requireHr(actor)
  return withTenant(tenant, async (tx) => {
    const q = await quote(tx, staffId, ruleId)
    return {
      staffId,
      rule: q.rule.code,
      serviceYears: q.serviceYears,
      monthlyWagePaise: q.monthlyWagePaise,
      amountPaise: q.amountPaise,
      eligible: q.eligible,
    }
  })
}

/**
 * Pay a gratuity on leaving: once per employment, computed rather than typed,
 * posted as a cost of employing people.
 *
 *   debit  the gratuity provision once the institution values one (P1-06d), else employer contributions
 *   credit bank or cash
 */
export async function payGratuity(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = payGratuitySchema.parse(input)
  return withTenant(tenant, async (tx) => {
    await lockGratuity(tx, tenant)
    const q = await quote(tx, d.staffId, d.ruleId)
    if (!q.person.leftOn) throw new HrError(409, 'still_employed', 'gratuity is paid when an employment ends')
    if (!q.eligible) {
      throw new HrError(
        409,
        'not_eligible',
        `${q.serviceYears} years of service; the rule asks for ${q.rule.minServiceYears}`,
      )
    }
    if (q.amountPaise === 0) throw new HrError(409, 'no_wage', 'none of the rule’s wage components were in force')
    const [row] = await tx
      .insert(gratuityPayouts)
      .values({
        institutionId: tenant,
        staffId: d.staffId,
        ruleId: d.ruleId,
        serviceYears: q.serviceYears,
        monthlyWagePaise: q.monthlyWagePaise,
        amountPaise: q.amountPaise,
        paidOn: d.paidOn,
        paidFrom: d.paidFrom,
        paidBy: actor.id,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new HrError(409, 'already_paid', 'gratuity for that employment has already been paid')
    const [valued] = await tx.select({ id: gratuityValuations.id }).from(gratuityValuations).limit(1)
    await postWithin(tx, tenant, actor.id, {
      postingDate: d.paidOn,
      memo: `Gratuity, ${q.person.name} (${q.person.employeeCode})`,
      sourceModule: 'hr',
      sourceRef: `gratuity:${row.id}`,
      lines: [
        valued
          ? { purpose: 'gratuity_provision', debitPaise: q.amountPaise }
          : { purpose: 'employer_cost', debitPaise: q.amountPaise, costCenter: q.person.department },
        { purpose: d.paidFrom === 'cash' ? 'cash' : 'bank', creditPaise: q.amountPaise },
      ],
    })
    return row
  })
}

// --- withholding -----------------------------------------------------------

export async function withholdSalary(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = withholdSalarySchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [person] = await tx.select().from(staff).where(eq(staff.id, d.staffId))
    if (!person) throw new HrError(404, 'no_such_staff', 'no such staff record')
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hr.salary_withheld',
      entity: 'hr_staff',
      entityId: person.id,
      reason: d.reason,
      detail: { from: d.fromPeriod },
    })
    const [row] = await tx
      .insert(salaryWithholdings)
      .values({
        institutionId: tenant,
        staffId: d.staffId,
        fromPeriod: d.fromPeriod,
        reason: d.reason,
        createdBy: actor.id,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new HrError(409, 'already_withheld', 'their salary is already being held back')
    return row
  })
}

/** Stop holding back future salary. Months already held are released one by one. */
export async function liftWithholding(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const { staffId } = liftWithholdingSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .update(salaryWithholdings)
      .set({ liftedAt: new Date(), liftedBy: actor.id })
      .where(and(eq(salaryWithholdings.staffId, staffId), isNull(salaryWithholdings.liftedAt)))
      .returning()
    if (!row) throw new HrError(409, 'not_withheld', 'their salary is not being held back')
    return row
  })
}

/** Whether a month's payslip for this person is held back. */
export async function isWithheld(tx: Tx, staffId: string, period: string) {
  const [row] = await tx
    .select({ id: salaryWithholdings.id })
    .from(salaryWithholdings)
    .where(
      and(
        eq(salaryWithholdings.staffId, staffId),
        isNull(salaryWithholdings.liftedAt),
        lte(salaryWithholdings.fromPeriod, period),
      ),
    )
  return !!row
}

/**
 * Pay one held-back payslip: audited, because it is money going to somebody
 * the institution had decided not to pay, and posted as the liability the
 * payslip accrued being discharged.
 */
export async function releasePayslip(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = releasePayslipSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [slip] = await tx.select().from(payslips).where(eq(payslips.id, d.payslipId)).for('update')
    if (!slip) throw new HrError(404, 'no_such_payslip', 'no such payslip')
    if (!slip.withheld) throw new HrError(409, 'not_withheld', 'that payslip was not held back')
    if (slip.releasedAt) throw new HrError(409, 'already_released', 'that payslip has already been released')
    // Paying someone the institution had decided not to pay needs a second person (NEW-44, P2-01).
    const g = await wf
      .gate(tx, tenant, actor, {
        docType: 'payslip_release', docId: slip.id, amountPaise: slip.netPaise,
        payload: { payslipId: d.payslipId, paidOn: d.paidOn, paidFrom: d.paidFrom, reason: d.reason },
        title: `Held-back payslip ${slip.period.slice(0, 7)}`, link: '/m/hr/payroll/withheld',
      })
      .catch(workflowRefusal)
    if (!g.go) {
      return { id: slip.id, requested: true, requestId: g.requestId, notice: 'Release requested. It needs approval before it is paid.' }
    }
    const [person] = await tx.select().from(staff).where(eq(staff.id, slip.staffId))
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hr.payslip_released',
      entity: 'hr_payslips',
      entityId: slip.id,
      reason: d.reason,
      detail: { period: slip.period, netPaise: slip.netPaise, ...(g.requestId ? { requestId: g.requestId } : {}) },
    })
    const [updated] = await tx
      .update(payslips)
      .set({ releasedAt: new Date() })
      .where(eq(payslips.id, slip.id))
      .returning()
    if (slip.netPaise > 0) {
      await postWithin(tx, tenant, actor.id, {
        postingDate: d.paidOn,
        memo: `${slip.period.slice(0, 7)} salary released, ${person!.name}`,
        sourceModule: 'hr',
        sourceRef: `salary-release:${slip.id}`,
        lines: [
          { purpose: 'salaries_payable', debitPaise: slip.netPaise },
          { purpose: d.paidFrom === 'cash' ? 'cash' : 'bank', creditPaise: slip.netPaise },
        ],
      })
    }
    if (g.requestId) await wf.markDone(tx, g.requestId).catch(workflowRefusal)
    return updated!
  })
}

function workflowRefusal(e: unknown): never {
  throw e instanceof wf.WorkflowError ? new HrError(e.status, e.code, e.message) : e
}

export async function listWithheld(actor: Actor) {
  const tenant = requireHr(actor)
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: payslips.id,
        staffId: payslips.staffId,
        staffName: staff.name,
        employeeCode: staff.employeeCode,
        period: payslips.period,
        netPaise: payslips.netPaise,
        releasedAt: payslips.releasedAt,
      })
      .from(payslips)
      .innerJoin(staff, eq(staff.id, payslips.staffId))
      .where(eq(payslips.withheld, true))
      .orderBy(desc(payslips.period)),
  )
}

// --- part months -------------------------------------------------------------

/** The institution's basis for part months; calendar until one is set. */
export async function payrollBasis(tx: Tx): Promise<ProrationBasis> {
  const [row] = await tx.select({ basis: payrollSettings.prorationBasis }).from(payrollSettings)
  return (row?.basis as ProrationBasis | undefined) ?? 'calendar'
}

/** Whether statutory pay applies to a month: null when it is off for it (P1-06a). */
export async function statutorySettings(
  tx: Tx,
  period: string,
): Promise<{ pfRegistered: boolean; esiRegistered: boolean } | null> {
  const [row] = await tx.select().from(payrollSettings)
  if (!row || row.statutoryFrom === null || period < row.statutoryFrom) return null
  return { pfRegistered: row.pfRegistered, esiRegistered: row.esiRegistered }
}

async function readSettings(tx: Tx) {
  const [row] = await tx.select().from(payrollSettings)
  return {
    prorationBasis: (row?.prorationBasis ?? 'calendar') as ProrationBasis,
    statutoryFrom: row?.statutoryFrom ?? null,
    pfRegistered: row?.pfRegistered ?? false,
    esiRegistered: row?.esiRegistered ?? false,
    defaultRegimeId: row?.defaultRegimeId ?? null,
  }
}

export async function getPayrollSettings(actor: Actor) {
  const tenant = requireHr(actor)
  return withTenant(tenant, (tx) => readSettings(tx))
}

/** Audited: it changes what every joiner, leaver and day of unpaid leave is paid. */
export async function setPayrollSettings(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = payrollSettingsSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const before = await readSettings(tx)
    const from = before.prorationBasis
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hr.payroll_basis_set',
      entity: 'hr_payroll_settings',
      entityId: tenant,
      reason: `part months paid on the ${d.prorationBasis} basis`,
      detail: { from, to: d.prorationBasis },
    })
    if (d.defaultRegimeId !== null) {
      const [regime] = await tx.select({ id: taxRegimes.id }).from(taxRegimes).where(eq(taxRegimes.id, d.defaultRegimeId))
      if (!regime) throw new HrError(404, 'not_found', 'no such tax regime')
    }
    const to = { statutoryFrom: d.statutoryFrom, pfRegistered: d.pfRegistered, esiRegistered: d.esiRegistered, defaultRegimeId: d.defaultRegimeId }
    const was = { statutoryFrom: before.statutoryFrom, pfRegistered: before.pfRegistered, esiRegistered: before.esiRegistered, defaultRegimeId: before.defaultRegimeId }
    if (JSON.stringify(was) !== JSON.stringify(to)) {
      await audit(tx, {
        institutionId: tenant,
        actorId: actor.id,
        actorEmail: actor.email ?? null,
        moduleId: MODULE,
        action: 'hr.statutory_settings_set',
        entity: 'hr_payroll_settings',
        entityId: tenant,
        reason: 'statutory pay settings changed',
        detail: { from: was, to },
      })
    }
    await tx
      .insert(payrollSettings)
      .values({ institutionId: tenant, prorationBasis: d.prorationBasis, ...to })
      .onConflictDoUpdate({
        target: payrollSettings.institutionId,
        set: { prorationBasis: d.prorationBasis, ...to, updatedAt: new Date() },
      })
    return { prorationBasis: d.prorationBasis, ...to }
  })
}

// --- statutory identity and professional tax (P1-06a) ---------------------------

const IDENTITY_FIELDS = ['pan', 'uan', 'esiNumber', 'bankAccount', 'bankIfsc', 'workState', 'pfMember', 'pfOnActual', 'epsExcluded', 'esiExempt'] as const

function identityOf(r: typeof staff.$inferSelect) {
  return {
    staffId: r.id,
    pan: r.pan, uan: r.uan, esiNumber: r.esiNumber, bankAccount: r.bankAccount, bankIfsc: r.bankIfsc,
    workState: r.workState, pfMember: r.pfMember, pfOnActual: r.pfOnActual, epsExcluded: r.epsExcluded, esiExempt: r.esiExempt,
  }
}

/** Admin only: a PAN and a bank account are not for every accounts clerk. */
export async function getStatutoryIdentity(actor: Actor, staffId: string) {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx.select().from(staff).where(eq(staff.id, staffId))
    if (!row) throw new HrError(404, 'not_found', 'no such member of staff')
    return identityOf(row)
  })
}

/** Audited by field name, never by value. */
export async function setStatutoryIdentity(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = setStatutoryIdentitySchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx.select().from(staff).where(eq(staff.id, d.staffId)).for('no key update')
    if (!row) throw new HrError(404, 'not_found', 'no such member of staff')
    const changed = IDENTITY_FIELDS.filter((f) => row[f] !== d[f])
    const [updated] = await tx
      .update(staff)
      .set({
        pan: d.pan, uan: d.uan, esiNumber: d.esiNumber, bankAccount: d.bankAccount, bankIfsc: d.bankIfsc,
        workState: d.workState, pfMember: d.pfMember, pfOnActual: d.pfOnActual, epsExcluded: d.epsExcluded, esiExempt: d.esiExempt,
      })
      .where(eq(staff.id, d.staffId))
      .returning()
    if (changed.length > 0) {
      await audit(tx, {
        institutionId: tenant,
        actorId: actor.id,
        actorEmail: actor.email ?? null,
        moduleId: MODULE,
        action: 'hr.statutory_identity_set',
        entity: 'hr_staff',
        entityId: d.staffId,
        reason: 'statutory details changed',
        detail: { changed },
      })
    }
    return identityOf(updated!)
  })
}

const slabOut = (r: typeof ptSlabs.$inferSelect) => ({
  state: r.state, effectiveFrom: r.effectiveFrom, fromPaise: r.fromPaise, toPaise: r.toPaise,
  amountPaise: r.amountPaise, februaryPaise: r.februaryPaise,
})

export async function listPtSlabs(actor: Actor, state?: string) {
  const tenant = requireHr(actor)
  return withTenant(tenant, async (tx) =>
    (
      await tx
        .select()
        .from(ptSlabs)
        .where(state ? eq(ptSlabs.state, state) : undefined)
        .orderBy(asc(ptSlabs.state), desc(ptSlabs.effectiveFrom), asc(ptSlabs.fromPaise))
    ).map(slabOut),
  )
}

/** Replaces every slab for a state from a month. Audited. */
export async function setPtSlabs(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = setPtSlabsSchema.parse(input)
  const slabs = [...d.slabs].sort((a, b) => a.from - b.from)
  slabs.forEach((s, i) => {
    const prev = slabs[i - 1]
    if ((prev && (prev.to === null || s.from <= prev.to)) || (s.to !== null && s.to < s.from)) {
      throw new HrError(400, 'slabs_overlap', 'slabs must rise without overlapping, and only the last may be open')
    }
  })
  return withTenant(tenant, async (tx) => {
    await tx.delete(ptSlabs).where(and(eq(ptSlabs.state, d.state), eq(ptSlabs.effectiveFrom, d.effectiveFrom)))
    await tx.insert(ptSlabs).values(
      slabs.map((s) => ({
        institutionId: tenant, state: d.state, effectiveFrom: d.effectiveFrom,
        fromPaise: s.from, toPaise: s.to, amountPaise: s.amount, februaryPaise: s.february,
      })),
    )
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hr.pt_slabs_set',
      entity: 'hr_pt_slabs',
      entityId: `${d.state}:${d.effectiveFrom}`,
      reason: `professional tax slabs for ${d.state} from ${d.effectiveFrom.slice(0, 7)}`,
      detail: { count: slabs.length },
    })
    return (await tx.select().from(ptSlabs).where(eq(ptSlabs.state, d.state)).orderBy(desc(ptSlabs.effectiveFrom), asc(ptSlabs.fromPaise))).map(slabOut)
  })
}

/** Arrears recoverable, newest month first; for one month when given. */
export async function listArrears(actor: Actor, period?: string) {
  const tenant = requireHr(actor)
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: payrollArrears.id,
        staffId: payrollArrears.staffId,
        staffName: staff.name,
        employeeCode: staff.employeeCode,
        period: payrollArrears.period,
        payslipId: payrollArrears.payslipId,
        arrearsPaise: payrollArrears.amountPaise,
      })
      .from(payrollArrears)
      .innerJoin(staff, eq(staff.id, payrollArrears.staffId))
      .where(period ? eq(payrollArrears.period, `${period.slice(0, 7)}-01`) : undefined)
      .orderBy(desc(payrollArrears.period), asc(staff.employeeCode))
      .limit(500),
  )
}

// --- runs ------------------------------------------------------------------

export async function listRuns(actor: Actor) {
  const tenant = requireHr(actor)
  return withTenant(tenant, (tx) =>
    tx.select().from(payrollRuns).orderBy(desc(payrollRuns.createdAt)).limit(120),
  )
}

// --- tax declarations and previous employment (P1-06b) -----------------------

/** `2026` → `2026-27`. */
const yearName = (y: number) => `${y}-${String((y + 1) % 100).padStart(2, '0')}`

async function staffOrThrow(tx: Tx, staffId: string) {
  const [row] = await tx.select().from(staff).where(eq(staff.id, staffId))
  if (!row) throw new HrError(404, 'not_found', 'no such member of staff')
  return row
}

/** Replaces a person's declarations for a year. Audited by head, never by amount. */
export async function setTaxDeclarations(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = setTaxDeclarationsSchema.parse(input)
  const heads = d.rows.map((r) => r.head)
  if (new Set(heads).size !== heads.length) throw new HrError(400, 'duplicate_head', 'each head may appear once')
  return withTenant(tenant, async (tx) => {
    await staffOrThrow(tx, d.staffId)
    await tx.delete(taxDeclarations).where(and(eq(taxDeclarations.staffId, d.staffId), eq(taxDeclarations.taxYear, d.taxYear)))
    const rows = d.rows.length
      ? await tx
          .insert(taxDeclarations)
          .values(
            d.rows.map((r) => ({
              institutionId: tenant, staffId: d.staffId, taxYear: d.taxYear, head: r.head,
              declaredPaise: r.declared, provedPaise: r.proved, metro: r.metro,
            })),
          )
          .returning()
      : []
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hr.tax_declarations_set',
      entity: 'hr_staff',
      entityId: d.staffId,
      reason: `tax declarations for ${yearName(d.taxYear)}`,
      detail: { heads },
    })
    return rows
  })
}

/** Salary and tax from an earlier employer in the year: one row per year, replaced. Audited. */
export async function setPreviousEmployment(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = setPreviousEmploymentSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    await staffOrThrow(tx, d.staffId)
    const [row] = await tx
      .insert(taxPreviousEmployment)
      .values({ institutionId: tenant, staffId: d.staffId, taxYear: d.taxYear, incomePaise: d.income, tdsPaise: d.tds })
      .onConflictDoUpdate({
        target: [taxPreviousEmployment.staffId, taxPreviousEmployment.taxYear],
        set: { incomePaise: d.income, tdsPaise: d.tds, updatedAt: new Date() },
      })
      .returning()
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hr.tax_previous_set',
      entity: 'hr_staff',
      entityId: d.staffId,
      reason: `previous employment for ${yearName(d.taxYear)}`,
      detail: {},
    })
    return row!
  })
}

/** A person's tax inputs for a year, for the tax page. Admin only: it shows the PAN. */
export async function taxDetails(actor: Actor, staffId: string, taxYear: number) {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const person = await staffOrThrow(tx, staffId)
    const declarations = await tx
      .select()
      .from(taxDeclarations)
      .where(and(eq(taxDeclarations.staffId, staffId), eq(taxDeclarations.taxYear, taxYear)))
    const [previous] = await tx
      .select()
      .from(taxPreviousEmployment)
      .where(and(eq(taxPreviousEmployment.staffId, staffId), eq(taxPreviousEmployment.taxYear, taxYear)))
    return { identity: identityOf(person), declarations, previous: previous ?? null }
  })
}

/** Months after `period` up to and including `leftOn`'s month: 0 when they leave this month. */
function monthsUntil(period: string, leftOn: string): number {
  const p = Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7))
  const l = Number(leftOn.slice(0, 4)) * 12 + Number(leftOn.slice(5, 7))
  return Math.max(0, l - p)
}

/**
 * This month's TDS once statutory pay is on (P1-06b, ACC-17): the year from
 * what was actually paid, an earlier employer, this month and the months
 * still to come, under the person's regime or the institution's default.
 * Null component and record when there is no regime to use.
 */
export async function tdsDeduction(
  tx: Tx,
  a: {
    person: { id: string; pan: string | null; leftOn: string | null }
    period: string
    base: Payslip
    extraCodes: Set<string>
    contracted: Component[]
  },
): Promise<{ component: Component | null; record: TaxRecord | null }> {
  const elections = await tx
    .select({ regime: taxRegimes, taxYear: taxElections.taxYear })
    .from(taxElections)
    .innerJoin(taxRegimes, eq(taxRegimes.id, taxElections.regimeId))
    .where(eq(taxElections.staffId, a.person.id))
  let r = elections.find((e) => e.taxYear === taxYearOf(a.period, e.regime.yearStartsMonth))?.regime
  if (!r) {
    const [settings] = await tx.select({ id: payrollSettings.defaultRegimeId }).from(payrollSettings)
    if (settings?.id) [r] = await tx.select().from(taxRegimes).where(eq(taxRegimes.id, settings.id))
  }
  if (!r) return { component: null, record: null }

  const taxYear = taxYearOf(a.period, r.yearStartsMonth)
  const start = `${taxYear}-${String(r.yearStartsMonth).padStart(2, '0')}-01`
  const slabs = await tx.select().from(taxSlabs).where(eq(taxSlabs.regimeId, r.id))
  const surcharges = await tx.select().from(taxSurcharges).where(eq(taxSurcharges.regimeId, r.id))

  const earlierSlips = await tx
    .select({ lines: payslips.lines })
    .from(payslips)
    .where(and(eq(payslips.staffId, a.person.id), gte(payslips.period, start), sql`${payslips.period} < ${a.period}`))
  const earlierLines = earlierSlips.flatMap((p) => p.lines as { code: string; kind: string; appliedPaise: number; taxable?: boolean }[])
  const earlierTdsPaise = earlierLines.filter((l) => l.code === 'income_tax').reduce((n, l) => n + l.appliedPaise, 0)

  const [previous] = await tx
    .select()
    .from(taxPreviousEmployment)
    .where(and(eq(taxPreviousEmployment.staffId, a.person.id), eq(taxPreviousEmployment.taxYear, taxYear)))
  const declarations = await tx
    .select()
    .from(taxDeclarations)
    .where(and(eq(taxDeclarations.staffId, a.person.id), eq(taxDeclarations.taxYear, taxYear)))

  const regular = a.base.lines.filter((l) => !a.extraCodes.has(l.code))
  const thisMonth = figuresOf(regular)
  const oneOffPaise = a.base.lines
    .filter((l) => a.extraCodes.has(l.code) && l.taxable !== false)
    .reduce((n, l) => n + l.appliedPaise, 0)
  let projectedMonths = monthsLeftInTaxYear(a.period, r.yearStartsMonth) - 1
  if (a.person.leftOn !== null) projectedMonths = Math.min(projectedMonths, monthsUntil(a.period, a.person.leftOn))
  // A personal component that ends before the projection does is not projected at all:
  // under-projecting is trued up month by month, over-deducted tax is never refunded (P1-06b review).
  const y = Number(a.period.slice(0, 4))
  const m = Number(a.period.slice(5, 7))
  const horizonEnd = new Date(Date.UTC(y, m - 1 + projectedMonths + 1, 0)).toISOString().slice(0, 10)
  const ending = await tx
    .select({ code: payComponents.code })
    .from(payComponents)
    .where(and(eq(payComponents.staffId, a.person.id), gte(payComponents.effectiveTo, a.period), sql`${payComponents.effectiveTo} < ${horizonEnd}`))
  const endsEarly = new Set(ending.map((c) => c.code))
  // ponytail: PT projected flat, February's higher PT not foreseen.
  const projected = {
    ...figuresOf(a.contracted.filter((c) => !endsEarly.has(c.code)).map((c) => ({ ...c, appliedPaise: c.amountPaise }))),
    pfPaise: thisMonth.pfPaise,
    ptPaise: thisMonth.ptPaise,
  }

  const est = estimateTds({
    regime: {
      standardDeductionPaise: r.standardDeductionPaise,
      cessBp: r.cessBp,
      rebateUpToPaise: r.rebateUpToPaise,
      rebateMaxPaise: r.rebateMaxPaise,
      rebateMarginalRelief: r.rebateMarginalRelief,
      allowsDeductions: r.allowsDeductions,
      slabs: slabs.map((s) => ({ fromPaise: s.fromPaise, toPaise: s.toPaise, rateBp: s.rateBp })),
      surcharges: surcharges.map((s) => ({ abovePaise: s.abovePaise, rateBp: s.rateBp })),
    },
    hasPan: a.person.pan !== null,
    projectedMonths,
    earlier: figuresOf(earlierLines),
    earlierTdsPaise,
    previous: { incomePaise: previous?.incomePaise ?? 0, tdsPaise: previous?.tdsPaise ?? 0 },
    thisMonth: { ...thisMonth, oneOffPaise },
    projected,
    declarations: declarations.map((d) => ({ head: d.head as TaxHead, declaredPaise: d.declaredPaise, provedPaise: d.provedPaise, metro: d.metro })),
  })
  return {
    component: est.monthPaise > 0
      ? { code: 'income_tax', label: `Income tax (${r.code})`, kind: 'deduction', amountPaise: est.monthPaise }
      : null,
    record: { regimeCode: r.code, taxYear, ...est.record },
  }
}
