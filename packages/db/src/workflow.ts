import { sql, type SQL } from 'drizzle-orm'
import { audit } from './audit'

/**
 * The workflow engine (P2-01, decisions 526 to 555).
 *
 * A subpath export (`@campusos/db/workflow`) lent to plugins by the host, so a
 * module asks for an approval inside its own transaction without depending on
 * another module. Plain SQL throughout: the tables are core 0018 and are not
 * declared in the drizzle schema (the `sensitive_reads` pattern).
 */

/** A transaction handed out by `withTenant` (the audit helper's executor). */
export type Tx = Parameters<typeof audit>[0]
export type WfActor = { id: string; email?: string | null; role: string }

export type ApproverKind = 'role' | 'user' | 'set'
export interface StepDef {
  seq: number
  kind: ApproverKind
  approver: string
  slaHours: number | null
  escalateToRole: string | null
}
export interface Rule {
  id: string | null
  docType: string
  minAmountPaise: number
  steps: StepDef[]
}

export class WorkflowError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'WorkflowError'
  }
}

export const STAFF_ROLES = ['super_admin', 'institution_admin', 'hod', 'faculty', 'accounts_staff', 'library_staff', 'hostel_staff'] as const
const ADMIN_ROLES = ['institution_admin', 'super_admin']
const TODAY = sql`(now() at time zone 'Asia/Kolkata')::date`

async function rows<T>(tx: Tx, q: SQL): Promise<T[]> {
  return ((await tx.execute(q)) as { rows: T[] }).rows
}

/** A stable fingerprint of what is being approved: change the draft and it changes. */
export function fingerprint(doc: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object' && !(v instanceof Date)
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .filter(([k]) => !['updatedAt', 'createdAt', 'id'].includes(k))
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, x]) => [k, canonical(x)]),
          )
        : v instanceof Date
          ? v.toISOString()
          : v
  // Not cryptographic: it only has to change when the document does.
  const s = JSON.stringify(canonical(doc))
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619) >>> 0
    h2 = Math.imul(h2 + s.charCodeAt(i), 2246822519) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}${s.length.toString(16)}`
}

// --- document types, approver sets ------------------------------------------------------

export interface DocType {
  docType: string
  moduleId: string
  label: string
  mandatory: boolean
  selfCheck: string | null
}

type DocTypeRow = { doc_type: string; module_id: string; label: string; mandatory: boolean; self_check: string | null }
const docTypeOf = (r: DocTypeRow): DocType => ({
  docType: r.doc_type, moduleId: r.module_id, label: r.label, mandatory: r.mandatory, selfCheck: r.self_check,
})

export async function docType(tx: Tx, name: string): Promise<DocType> {
  const [r] = await rows<DocTypeRow>(tx, sql`select doc_type, module_id, label, mandatory, self_check from workflow_doc_types where doc_type = ${name}`)
  if (!r) throw new WorkflowError(400, 'unknown_doc_type', 'no such document type')
  return docTypeOf(r)
}

export async function docTypes(tx: Tx): Promise<DocType[]> {
  return (await rows<DocTypeRow>(tx, sql`select doc_type, module_id, label, mandatory, self_check from workflow_doc_types order by label`)).map(docTypeOf)
}

export async function approverSets(tx: Tx): Promise<{ setName: string; label: string }[]> {
  return (await rows<{ set_name: string; label: string }>(tx, sql`select set_name, label from campusos_workflow_sets()`)).map((r) => ({
    setName: r.set_name, label: r.label,
  }))
}

// --- rules ------------------------------------------------------------------------------

type StepRow = { rule_id: string; seq: number; approver_kind: ApproverKind; approver: string; sla_hours: number | null; escalate_to_role: string | null }
const stepOf = (r: StepRow): StepDef => ({
  seq: r.seq, kind: r.approver_kind, approver: r.approver, slaHours: r.sla_hours, escalateToRole: r.escalate_to_role,
})

const MANDATORY_DEFAULT: Omit<StepDef, 'seq'> = { kind: 'role', approver: 'institution_admin', slaHours: null, escalateToRole: null }

/** The rule a document of this size falls under: the greatest threshold not above the amount. */
export async function ruleFor(tx: Tx, type: string, amountPaise: number): Promise<Rule | null> {
  const [r] = await rows<{ id: string; min: string }>(tx, sql`
    select id::text as id, min_amount_paise::text as min from workflow_rules
     where doc_type = ${type} and min_amount_paise <= ${amountPaise}
     order by min_amount_paise desc limit 1`)
  if (r) {
    const steps = await rows<StepRow>(tx, sql`select rule_id::text as rule_id, seq, approver_kind, approver, sla_hours, escalate_to_role from workflow_rule_steps where rule_id = ${r.id}::uuid order by seq`)
    return { id: r.id, docType: type, minAmountPaise: Number(r.min), steps: steps.map(stepOf) }
  }
  if ((await docType(tx, type)).mandatory) return { id: null, docType: type, minAmountPaise: 0, steps: [{ seq: 1, ...MANDATORY_DEFAULT }] }
  return null
}

export async function listRules(tx: Tx): Promise<(Rule & { label: string; moduleId: string })[]> {
  const rules = await rows<{ id: string; doc_type: string; min: string; label: string; module_id: string }>(tx, sql`
    select r.id::text as id, r.doc_type, r.min_amount_paise::text as min, t.label, t.module_id
      from workflow_rules r join workflow_doc_types t on t.doc_type = r.doc_type
     order by r.doc_type, r.min_amount_paise`)
  const steps = await rows<StepRow>(tx, sql`select rule_id::text as rule_id, seq, approver_kind, approver, sla_hours, escalate_to_role from workflow_rule_steps order by rule_id, seq`)
  return rules.map((r) => ({
    id: r.id, docType: r.doc_type, minAmountPaise: Number(r.min), label: r.label, moduleId: r.module_id,
    steps: steps.filter((s) => s.rule_id === r.id).map(stepOf),
  }))
}

const isStaffRole = (role: string) => (STAFF_ROLES as readonly string[]).includes(role)

export async function setRule(
  tx: Tx,
  institutionId: string,
  actor: WfActor,
  input: { docType: string; minAmountPaise: number; steps: Omit<StepDef, 'seq'>[] },
): Promise<{ id: string }> {
  const dt = await docType(tx, input.docType)
  if (input.steps.length < 1 || input.steps.length > 5) throw new WorkflowError(400, 'bad_steps', 'give one to five steps, in order')
  if (!Number.isInteger(input.minAmountPaise) || input.minAmountPaise < 0) {
    throw new WorkflowError(400, 'bad_amount', 'say from what amount, in rupees')
  }
  const bad = () => new WorkflowError(400, 'bad_approver', 'choose a staff role, a member of staff or an approver group')
  const sets = (await approverSets(tx)).map((s) => s.setName)
  for (const s of input.steps) {
    if (s.escalateToRole && !isStaffRole(s.escalateToRole)) throw bad()
    if (s.slaHours !== null && (!Number.isInteger(s.slaHours) || s.slaHours < 1 || s.slaHours > 720)) {
      throw new WorkflowError(400, 'bad_steps', 'give one to five steps, in order')
    }
    if (s.kind === 'role' && !isStaffRole(s.approver)) throw bad()
    if (s.kind === 'set' && !sets.includes(s.approver)) throw bad()
    if (s.kind === 'user') {
      const [u] = await rows<{ role: string }>(tx, sql`select role from users where id = ${s.approver}`)
      if (!u || !isStaffRole(u.role)) throw bad()
    }
  }
  const [rule] = await rows<{ id: string }>(tx, sql`
    insert into workflow_rules (institution_id, doc_type, min_amount_paise, created_by)
    values (${institutionId}::uuid, ${input.docType}, ${input.minAmountPaise}, ${actor.id})
    on conflict (institution_id, doc_type, min_amount_paise) do update set created_by = excluded.created_by
    returning id::text as id`)
  await tx.execute(sql`delete from workflow_rule_steps where rule_id = ${rule!.id}::uuid`)
  for (const [i, s] of input.steps.entries()) {
    await tx.execute(sql`
      insert into workflow_rule_steps (rule_id, institution_id, seq, approver_kind, approver, sla_hours, escalate_to_role)
      values (${rule!.id}::uuid, ${institutionId}::uuid, ${i + 1}, ${s.kind}, ${s.approver}, ${s.slaHours}, ${s.escalateToRole})`)
  }
  await audit(tx, {
    institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: dt.moduleId,
    action: 'workflow.rule_set', entity: 'workflow_rules', entityId: rule!.id,
    reason: `approval rule for ${dt.label.toLowerCase()} saved`,
    detail: { docType: input.docType, minAmountPaise: input.minAmountPaise, steps: input.steps },
  })
  return { id: rule!.id }
}

export async function removeRule(tx: Tx, institutionId: string, actor: WfActor, ruleId: string): Promise<void> {
  const [r] = await rows<{ doc_type: string; min: string; module_id: string; label: string }>(tx, sql`
    delete from workflow_rules r using workflow_doc_types t
     where r.id = ${ruleId}::uuid and t.doc_type = r.doc_type
    returning r.doc_type, r.min_amount_paise::text as min, t.module_id, t.label`)
  if (!r) throw new WorkflowError(404, 'no_such_rule', 'no such rule')
  await audit(tx, {
    institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: r.module_id,
    action: 'workflow.rule_removed', entity: 'workflow_rules', entityId: ruleId,
    reason: `approval rule for ${r.label.toLowerCase()} removed`,
    detail: { docType: r.doc_type, minAmountPaise: Number(r.min) },
  })
}

/** Who a step is for, in words: `institution admin`, `a named person`, `approver`. */
export function describe(step: StepDef): string {
  if (step.kind === 'role') return step.approver.replaceAll('_', ' ')
  if (step.kind === 'user') return 'a named person'
  return step.approver.slice(step.approver.indexOf('_') + 1).replaceAll('_', ' ')
}

/** Whether the type's self check (single-officer mode for finance) lets a creator decide. */
export async function selfOk(tx: Tx, institutionId: string, type: string): Promise<boolean> {
  const dt = await docType(tx, type)
  if (!dt.selfCheck || !/^[a-z_]{3,60}$/.test(dt.selfCheck)) return false
  const [exists] = await rows<{ ok: boolean }>(tx, sql`select to_regprocedure(${dt.selfCheck + '(uuid)'}) is not null as ok`)
  if (!exists?.ok) return false
  const [r] = await rows<{ ok: boolean }>(tx, sql`select ${sql.raw(`public.${dt.selfCheck}`)}(${institutionId}::uuid) as ok`)
  return r?.ok === true
}

/** Whether the user is who the step names. */
export async function matches(tx: Tx, userId: string, role: string, step: StepDef): Promise<boolean> {
  if (step.kind === 'role') return role === step.approver
  if (step.kind === 'user') return userId === step.approver
  const [r] = await rows<{ ok: boolean }>(tx, sql`select campusos_workflow_in_set(${userId}, ${step.approver}) as ok`)
  return r?.ok === true
}

// --- delegation -------------------------------------------------------------------------

const DAY = /^\d{4}-\d{2}-\d{2}$/

export async function delegate(
  tx: Tx,
  institutionId: string,
  actor: WfActor,
  input: { delegatorId?: string; delegateId: string; startsOn: string; endsOn: string; reason: string },
): Promise<{ id: string }> {
  const delegatorId = input.delegatorId || actor.id
  if (delegatorId !== actor.id && !ADMIN_ROLES.includes(actor.role)) {
    throw new WorkflowError(403, 'forbidden', 'you may delegate only your own approvals')
  }
  if (!DAY.test(input.startsOn) || !DAY.test(input.endsOn)) throw new WorkflowError(400, 'bad_dates', 'the end is before the start')
  const span = (Date.parse(input.endsOn) - Date.parse(input.startsOn)) / 86400000
  if (!(span >= 0)) throw new WorkflowError(400, 'bad_dates', 'the end is before the start')
  if (span > 90) throw new WorkflowError(400, 'delegation_too_long', 'a delegation lasts at most 90 days')
  if (delegatorId === input.delegateId) throw new WorkflowError(400, 'not_staff', 'choose a member of staff')
  for (const who of [delegatorId, input.delegateId]) {
    const [u] = await rows<{ role: string }>(tx, sql`select role from users where id = ${who}`)
    if (!u || !isStaffRole(u.role)) throw new WorkflowError(400, 'not_staff', 'choose a member of staff')
  }
  const [row] = await rows<{ id: string }>(tx, sql`
    insert into workflow_delegations (institution_id, delegator_id, delegate_id, starts_on, ends_on, reason, created_by)
    values (${institutionId}::uuid, ${delegatorId}, ${input.delegateId}, ${input.startsOn}::date, ${input.endsOn}::date, ${input.reason}, ${actor.id})
    returning id::text as id`)
  await audit(tx, {
    institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: 'approvals',
    action: 'workflow.delegated', entity: 'workflow_delegations', entityId: row!.id, reason: input.reason,
    detail: { delegatorId, delegateId: input.delegateId, startsOn: input.startsOn, endsOn: input.endsOn },
  })
  return { id: row!.id }
}

export async function revokeDelegation(tx: Tx, institutionId: string, actor: WfActor, id: string): Promise<void> {
  const [d] = await rows<{ delegator_id: string; delegate_id: string }>(tx, sql`
    select delegator_id, delegate_id from workflow_delegations where id = ${id}::uuid and revoked_at is null for update`)
  if (!d) throw new WorkflowError(404, 'no_such_delegation', 'no such delegation')
  if (!ADMIN_ROLES.includes(actor.role) && actor.id !== d.delegator_id && actor.id !== d.delegate_id) {
    throw new WorkflowError(403, 'forbidden', 'you may revoke only your own delegations')
  }
  await tx.execute(sql`update workflow_delegations set revoked_at = now(), revoked_by = ${actor.id} where id = ${id}::uuid`)
  await audit(tx, {
    institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: 'approvals',
    action: 'workflow.delegation_revoked', entity: 'workflow_delegations', entityId: id, reason: 'delegation revoked',
    detail: { delegatorId: d.delegator_id, delegateId: d.delegate_id },
  })
}

export interface DelegationRow {
  id: string
  delegatorId: string
  delegatorName: string | null
  delegateId: string
  delegateName: string | null
  startsOn: string
  endsOn: string
  reason: string
  active: boolean
  revokedAt: Date | null
}

export async function listDelegations(tx: Tx, actor: WfActor): Promise<DelegationRow[]> {
  const all = ADMIN_ROLES.includes(actor.role)
  const r = await rows<{
    id: string; delegator_id: string; delegator_name: string | null; delegate_id: string; delegate_name: string | null
    starts_on: string; ends_on: string; reason: string; active: boolean; revoked_at: Date | null
  }>(tx, sql`
    select d.id::text as id, d.delegator_id, a.name as delegator_name, d.delegate_id, b.name as delegate_name,
           to_char(d.starts_on, 'YYYY-MM-DD') as starts_on, to_char(d.ends_on, 'YYYY-MM-DD') as ends_on, d.reason,
           (d.revoked_at is null and d.starts_on <= ${TODAY} and d.ends_on >= ${TODAY}) as active, d.revoked_at
      from workflow_delegations d
      left join users a on a.id = d.delegator_id
      left join users b on b.id = d.delegate_id
     where ${all} or d.delegator_id = ${actor.id} or d.delegate_id = ${actor.id}
     order by d.created_at desc`)
  return r.map((x) => ({
    id: x.id, delegatorId: x.delegator_id, delegatorName: x.delegator_name, delegateId: x.delegate_id,
    delegateName: x.delegate_name, startsOn: x.starts_on, endsOn: x.ends_on, reason: x.reason,
    active: x.active, revokedAt: x.revoked_at,
  }))
}
