import { desc, eq, sql } from 'drizzle-orm'
import { audit, users, withTenant } from '@campusos/db'
import { formatPaise } from '@campusos/money'
import { feePayments } from '../schema'
import { duesPage, duesReport, FeeError, requireFinance, type Actor } from './operations'
import { slipRef } from './schemas'

/** What a clerk's device may hold while offline (P2-34, D2566): payers with something due, for the programmes chosen. */
const MAX_PROGRAMS = 10
const MAX_PAYERS = 5_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function offlinePayers(actor: Actor, programIds: string[], reportLimit = 20_000) {
  const tenant = requireFinance(actor)
  if (programIds.length > MAX_PROGRAMS || !programIds.every((p) => UUID.test(p))) {
    throw new FeeError(400, 'bad_programmes', `choose up to ${MAX_PROGRAMS} programmes`)
  }
  const head = await withTenant(tenant, async (tx) => {
    const [term] = (await tx.execute(sql`select id, code, name from academic_terms where is_current limit 1`)).rows as { id: string; code: string; name: string }[]
    const programs = (await tx.execute(sql`select id as value, code || ' · ' || name as label from academic_programs order by code`)).rows as { value: string; label: string }[]
    return { term: term ?? null, programs }
  })
  if (!head.term || programIds.length === 0) return { ...head, students: [], truncated: false }
  const term = head.term
  // The same figures as the dues page and as assertWithinDue: no second sum of what is owed.
  // ponytail: prices the whole term for one list; add a programme filter to duesReport if a term passes 20,000 payers.
  const report = await duesReport(actor, term.id, { ...duesPage(new Request('https://x/'), ''), limit: reportLimit })
  const due = new Map(report.rows.map((r) => [r.studentId, Math.max(0, r.outstandingPaise - r.overpaidPaise + r.notYetInvoicedPaise)]))
  return withTenant(tenant, async (tx) => {
    const list = `{${programIds.join(',')}}`
    const people = (await tx.execute(sql`
      select distinct u.id, coalesce(u.name, 'No name') as name, p.roll_no
        from academic_student_programs sp
        join academic_terms t on t.id = ${term.id}::uuid
        join users u on u.id = sp.student_id and u.role = 'student' and u.erased_at is null
        left join academic_student_profiles p on p.student_id = u.id
       where sp.program_id = any(${list}::uuid[]) and sp.declared_on <= t.ends_on
         and (sp.ended_on is null or sp.ended_on > t.starts_on)
       order by name, u.id`)).rows as { id: string; name: string; roll_no: string | null }[]
    const owing = people.filter((p) => (due.get(p.id) ?? 0) > 0)
    const students = owing.slice(0, MAX_PAYERS).map((p) => ({
      id: p.id, name: p.name, rollNo: p.roll_no, dueMinor: due.get(p.id)!, due: formatPaise(due.get(p.id)!),
    }))
    await audit(tx, {
      institutionId: tenant, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: 'fees',
      action: 'fees.offline_list_downloaded', entity: 'academic_terms', entityId: term.id,
      reason: `${students.length} payers of ${programIds.length} programmes for offline use`,
      detail: { programIds, students: students.length },
    })
    // Also when the report itself was cut: a payer it left out would look as if nothing were owed (NEW-1783).
    return { ...head, students, truncated: owing.length > MAX_PAYERS || report.total > report.rows.length }
  })
}

/** What became of a provisional slip: the live receipt, else the last voided or returned one. What the office needs before entering it by hand. */
export async function paymentBySlip(actor: Actor, ref: string) {
  const tenant = requireFinance(actor)
  const slip = slipRef.parse(ref)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({ paymentId: feePayments.id, status: feePayments.status, receiptNo: feePayments.receiptNo, payer: users.name, amountPaise: feePayments.amountPaise, receivedAt: feePayments.receivedAt })
      .from(feePayments).innerJoin(users, eq(users.id, feePayments.studentId))
      .where(eq(feePayments.offlineRef, slip))
      .orderBy(sql`(${feePayments.status} = 'live') desc`, desc(feePayments.receivedAt)).limit(1)
    // Payer and amount too, so the office can see whether it is the same payment.
    return { ref: slip, payment: row ? { ...row, amount: formatPaise(row.amountPaise) } : null }
  })
}
