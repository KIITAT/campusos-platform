import * as z from 'zod'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import { parseRupeesToPaise } from '@campusos/money'
import { ADMIN, tenant, type Actor } from './core'
export * from './core'
export { tick } from './tick'

/**
 * Operations of the approvals module (P2-01). The engine is `@campusos/db/workflow`;
 * this is the inbox, the rules and the delegations over it, for the screens and the API.
 */

const day = z.iso.date()

export const decideSchema = z
  .object({
    requestId: z.uuid(),
    step: z.coerce.number().int().min(1).max(5),
    decision: z.enum(['approved', 'rejected']),
    note: z.string().trim().max(500).optional().transform((v) => (v ? v : undefined)),
  })
  .meta({ id: 'ApprovalDecision' })

/** The rule form is flat, so a page can post it without script: `step<n>Kind`, `step<n>Approver`, `step<n>SlaHours`, `step<n>EscalateTo`. */
export const ruleSchema = z
  .looseObject({
    docType: z.string().trim().min(1).max(60),
    minAmount: z.string().trim().min(1).max(30),
  })
  .meta({ id: 'ApprovalRule' })

export const removeRuleSchema = z.object({ id: z.uuid() }).meta({ id: 'ApprovalRuleRemoval' })

export const delegateSchema = z
  .object({
    delegatorId: z.string().trim().max(100).optional().transform((v) => (v ? v : undefined)),
    delegateId: z.string().trim().min(1).max(100),
    startsOn: day,
    endsOn: day,
    reason: z.string().trim().min(10).max(300),
  })
  .meta({ id: 'ApprovalDelegation' })

export const revokeSchema = z.object({ id: z.uuid() }).meta({ id: 'ApprovalDelegationRevoke' })

/** What this person may decide now, oldest first. */
export async function inbox(actor: Actor) {
  const t = tenant(actor)
  return withTenant(t, (tx) => wf.inbox(tx, t, actor))
}

export async function decide(actor: Actor, input: unknown) {
  const t = tenant(actor)
  const data = decideSchema.parse(input)
  return withTenant(t, async (tx) => {
    const [own] = (await tx.execute(sql`
      select t.decide_in_module as own from workflow_requests r join workflow_doc_types t on t.doc_type = r.doc_type
       where r.id = ${data.requestId}::uuid`)).rows as { own: boolean }[]
    if (own?.own) throw new wf.WorkflowError(409, 'decide_in_module', 'open the proposal and decide it there')
    await wf.decide(tx, t, actor, { requestId: data.requestId, decision: data.decision, note: data.note, step: data.step })
    return { notice: data.decision === 'approved' ? 'Approved.' : 'Refused.' }
  })
}

/** One request this person may decide, for its page. */
export async function inboxRow(actor: Actor, requestId: string) {
  const t = tenant(actor)
  if (!z.uuid().safeParse(requestId).success) return null
  const [row] = await withTenant(t, (tx) => wf.inbox(tx, t, actor, requestId))
  return row ?? null
}

export async function rules(actor: Actor) {
  const t = tenant(actor, ADMIN)
  return withTenant(t, async (tx) => ({
    docTypes: await wf.docTypes(tx),
    sets: await wf.approverSets(tx),
    rules: await wf.listRules(tx),
  }))
}

function stepsOf(form: Record<string, unknown>): Omit<wf.StepDef, 'seq'>[] {
  const text = (key: string) => (typeof form[key] === 'string' ? (form[key] as string).trim() : '')
  const steps: Omit<wf.StepDef, 'seq'>[] = []
  let ended = false
  for (let n = 1; n <= 5; n++) {
    const kind = text(`step${n}Kind`)
    if (!kind) {
      ended = true
      continue
    }
    if (ended) throw new wf.WorkflowError(400, 'bad_steps', 'give one to five steps, in order')
    if (kind !== 'role' && kind !== 'user' && kind !== 'set') {
      throw new wf.WorkflowError(400, 'bad_approver', 'choose a staff role, a member of staff or an approver group')
    }
    const sla = text(`step${n}SlaHours`)
    steps.push({
      kind,
      approver: text(`step${n}Approver`),
      slaHours: sla ? Number(sla) : null,
      escalateToRole: text(`step${n}EscalateTo`) || null,
    })
  }
  return steps
}

export async function setRule(actor: Actor, input: unknown) {
  const t = tenant(actor, ADMIN)
  const data = ruleSchema.parse(input)
  const min = parseRupeesToPaise(data.minAmount)
  if (min === null) throw new wf.WorkflowError(400, 'bad_amount', 'say from what amount, in rupees')
  const steps = stepsOf(data)
  return withTenant(t, async (tx) => {
    await wf.setRule(tx, t, actor, { docType: data.docType, minAmountPaise: min, steps })
    return { notice: 'Rule saved.' }
  })
}

export async function removeRule(actor: Actor, input: unknown) {
  const t = tenant(actor, ADMIN)
  const data = removeRuleSchema.parse(input)
  return withTenant(t, async (tx) => {
    await wf.removeRule(tx, t, actor, data.id)
    return { notice: 'Rule removed.' }
  })
}

export async function delegations(actor: Actor) {
  const t = tenant(actor)
  return withTenant(t, (tx) => wf.listDelegations(tx, actor))
}

export async function delegate(actor: Actor, input: unknown) {
  const t = tenant(actor)
  const data = delegateSchema.parse(input)
  return withTenant(t, async (tx) => {
    const [user] = (await tx.execute<{ id: string }>(sql`
      select id from users where id = ${data.delegateId} or lower(email) = lower(${data.delegateId})
       order by (id = ${data.delegateId}) desc, id limit 1`)).rows
    const made = await wf.delegate(tx, t, actor, { ...data, delegateId: user?.id ?? data.delegateId })
    return { id: made.id, notice: 'Delegated.' }
  })
}

export async function revokeDelegation(actor: Actor, input: unknown) {
  const t = tenant(actor)
  const data = revokeSchema.parse(input)
  return withTenant(t, async (tx) => {
    await wf.revokeDelegation(tx, t, actor, data.id)
    return { notice: 'Delegation revoked.' }
  })
}

/** Staff to choose from, for the forms: name and role only. */
export async function staffChoices(actor: Actor) {
  const t = tenant(actor, ADMIN)
  const roles = sql.join(wf.STAFF_ROLES.map((r) => sql`${r}`), sql`, `)
  return withTenant(t, async (tx) =>
    (await tx.execute<{ id: string; name: string | null; role: string }>(sql`
      select id, name, role from users where erased_at is null and role in (${roles}) order by name`)).rows,
  )
}
