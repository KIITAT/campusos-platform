import { sql, type SQL } from 'drizzle-orm'
import { audit } from './audit'

/**
 * The workflow engine (P2-01, decisions 526 to 555).
 *
 * A subpath export (`@campusos/db/workflow`) lent to plugins by the host, so a
 * module asks for an approval inside its own transaction without depending on
 * another module. Plain SQL throughout: the tables are core 0023 and are not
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
const STAFF_SQL = sql.join(STAFF_ROLES.map((r) => sql`${r}`), sql`, `)
const ADMIN_SQL = sql.join(ADMIN_ROLES.map((r) => sql`${r}`), sql`, `)

const activeDelegation = (creator: SQL) => sql`
  d.revoked_at is null and d.starts_on <= ${TODAY} and d.ends_on >= ${TODAY}
  and d.delegator_id <> ${creator} and d.created_by is distinct from ${creator}`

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
  /** Decided on the owning module's page, which carries it out; the inbox only lists it (P2-31). */
  decideInModule: boolean
}

type DocTypeRow = { doc_type: string; module_id: string; label: string; mandatory: boolean; self_check: string | null; decide_in_module: boolean }
const docTypeOf = (r: DocTypeRow): DocType => ({
  docType: r.doc_type, moduleId: r.module_id, label: r.label, mandatory: r.mandatory, selfCheck: r.self_check, decideInModule: r.decide_in_module,
})

export async function docType(tx: Tx, name: string): Promise<DocType> {
  const [r] = await rows<DocTypeRow>(tx, sql`select doc_type, module_id, label, mandatory, self_check, decide_in_module from workflow_doc_types where doc_type = ${name}`)
  if (!r) throw new WorkflowError(400, 'unknown_doc_type', 'no such document type')
  return docTypeOf(r)
}

export async function docTypes(tx: Tx): Promise<DocType[]> {
  return (await rows<DocTypeRow>(tx, sql`select doc_type, module_id, label, mandatory, self_check, decide_in_module from workflow_doc_types order by label`)).map(docTypeOf)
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
  if (!dt.selfCheck) return false
  const [r] = await rows<{ ok: boolean }>(tx, sql`select campusos_workflow_self_ok(${institutionId}::uuid, ${dt.selfCheck}) as ok`)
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
  if (delegatorId !== actor.id && actor.role !== 'super_admin') {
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
    active: x.active, revokedAt: x.revoked_at ? new Date(x.revoked_at) : null,
  }))
}

// --- requests ---------------------------------------------------------------------------

export type RequestStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'done'

export interface Request {
  id: string
  docType: string
  docId: string
  fingerprint: string
  amountPaise: number
  ruleId: string | null
  steps: StepDef[]
  creatorId: string
  title: string
  link: string
  payload: Record<string, unknown> | null
  status: RequestStatus
  step: number
  stepSince: Date
  escalatedStep: number
}

type RequestRow = {
  id: string; doc_type: string; doc_id: string; fingerprint: string; amount: string; rule_id: string | null
  steps: StepDef[]; creator_id: string; title: string; link: string; payload: Record<string, unknown> | null
  status: RequestStatus; step: number; step_since: Date; escalated_step: number
}

const REQUEST_COLUMNS = sql`id::text as id, doc_type, doc_id, fingerprint, amount_paise::text as amount, rule_id::text as rule_id,
  steps, creator_id, title, link, payload, status, step, step_since, escalated_step`

const requestOf = (r: RequestRow): Request => ({
  id: r.id, docType: r.doc_type, docId: r.doc_id, fingerprint: r.fingerprint, amountPaise: Number(r.amount),
  ruleId: r.rule_id, steps: r.steps, creatorId: r.creator_id, title: r.title, link: r.link, payload: r.payload,
  status: r.status, step: r.step, stepSince: new Date(r.step_since), escalatedStep: r.escalated_step,
})

// The first step without an effective approval, or NULL if all steps count.
const EFFECTIVE_STEP = sql`(
  select min(s.step) from generate_series(1, jsonb_array_length(r.steps)) as s(step)
   where not exists (
     select 1 from workflow_decisions a where a.request_id = r.id and a.step = s.step and a.decision = 'approved'
       and case when a.decided_by = r.creator_id or a.on_behalf_of = r.creator_id
                then a.self_ok and campusos_workflow_self_ok(r.institution_id, t.self_check)
                else true end
   )
)`

export async function liveRequest(tx: Tx, type: string, id: string, lock = false): Promise<Request | null> {
  const [r] = await rows<RequestRow>(tx, sql`
    select ${REQUEST_COLUMNS} from workflow_requests
     where doc_type = ${type} and doc_id = ${id} and status in ('pending', 'approved')
     ${lock ? sql`for update` : sql``}`)
  return r ? requestOf(r) : null
}

export async function latestRequest(tx: Tx, type: string, id: string): Promise<Request | null> {
  const [r] = await rows<RequestRow>(tx, sql`
    select ${REQUEST_COLUMNS} from workflow_requests
     where doc_type = ${type} and doc_id = ${id} order by created_at desc limit 1`)
  return r ? requestOf(r) : null
}

export async function withdrawRequest(tx: Tx, type: string, id: string): Promise<void> {
  await tx.execute(sql`
    update workflow_requests set status = 'withdrawn', closed_at = now()
     where doc_type = ${type} and doc_id = ${id} and status in ('pending', 'approved')`)
}

type OpenRequest = {
  docType: string; docId: string; fingerprint: string; amountPaise: number; creatorId: string
  title: string; link: string; payload?: Record<string, unknown>
}

// Even a document with no request yet needs a lock before looking for a live row.
async function lockDocument(tx: Tx, institutionId: string, docType: string, docId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'workflow:' + institutionId + ':' + docType + ':' + docId}, 0))`)
}

/**
 * Open the approval round for a document as it stands (decision 534). No
 * matching rule: any live request is withdrawn and the answer is null. A live
 * request at the same fingerprint is returned as it is; at another it is
 * withdrawn and a new one opens at step 1.
 */
export async function openRequest(
  tx: Tx,
  institutionId: string,
  r: OpenRequest,
): Promise<Request | null> {
  await lockDocument(tx, institutionId, r.docType, r.docId)
  const live = await liveRequest(tx, r.docType, r.docId, true)
  const rule = await ruleFor(tx, r.docType, r.amountPaise)
  if (!rule) {
    if (live) await withdrawRequest(tx, r.docType, r.docId)
    return null
  }
  return openForRule(tx, institutionId, r, live, rule)
}

async function openForRule(tx: Tx, institutionId: string, r: OpenRequest, live: Request | null, rule: Rule): Promise<Request> {
  if (live?.fingerprint === r.fingerprint) return live
  if (live) await withdrawRequest(tx, r.docType, r.docId)
  const [row] = await rows<RequestRow>(tx, sql`
    insert into workflow_requests (institution_id, doc_type, doc_id, fingerprint, amount_paise, rule_id, steps, creator_id, title, link, payload)
    values (${institutionId}::uuid, ${r.docType}, ${r.docId}, ${r.fingerprint}, ${r.amountPaise}, ${rule.id}::uuid,
            ${JSON.stringify(rule.steps)}::jsonb, ${r.creatorId}, ${r.title}, ${r.link},
            ${r.payload ? JSON.stringify(r.payload) : null}::jsonb)
    returning ${REQUEST_COLUMNS}`)
  return requestOf(row!)
}

async function approvedDecisions(tx: Tx, requestId: string) {
  if (!requestId) return []
  return rows<{ step: number; decided_by: string; on_behalf_of: string | null }>(tx, sql`
    select step, decided_by, on_behalf_of from workflow_decisions
     where request_id = ${requestId}::uuid and decision = 'approved'`)
}

/**
 * Where a request stands now, recomputed from its decisions. An approval by
 * the creator, or on the creator's behalf, counts only while the self check
 * is true now (P0-07 D13).
 */
export async function stateOf(tx: Tx, institutionId: string, req: Request): Promise<{ status: RequestStatus; step: number }> {
  if (req.status === 'withdrawn' || req.status === 'rejected' || req.status === 'done') return { status: req.status, step: req.step }
  const [current] = await rows<{ step: number | null }>(tx, sql`
    select ${EFFECTIVE_STEP} as step from workflow_requests r join workflow_doc_types t on t.doc_type = r.doc_type
     where r.id = ${req.id}::uuid and r.institution_id = ${institutionId}::uuid`)
  if (!current) throw new WorkflowError(404, 'no_such_request', 'no such request')
  return current.step === null ? { status: 'approved', step: req.steps.length } : { status: 'pending', step: current.step }
}

type MayDecide = { ok: true; onBehalfOf: string | null; self: boolean } | { ok: false; error: WorkflowError }

/** Whether this person may decide this step, and in whose name (decision 532). */
export async function mayDecide(tx: Tx, institutionId: string, actor: WfActor, req: Request, stepNo: number): Promise<MayDecide> {
  const def = req.steps[stepNo - 1]
  if (!def) return { ok: false, error: new WorkflowError(409, 'workflow_moved', 'someone decided this step already; open it again') }
  const approvals = await approvedDecisions(tx, req.id)
  const approvedElsewhere = (who: string) =>
    approvals.some((d) => d.step !== stepNo && (d.decided_by === who || d.on_behalf_of === who))
  const isCreator = actor.id === req.creatorId
  const self = isCreator && (await selfOk(tx, institutionId, req.docType))
  if (isCreator && !self) {
    return { ok: false, error: new WorkflowError(403, 'separation_of_duties', 'you raised this request, so someone else must decide it') }
  }
  if (approvedElsewhere(actor.id)) {
    return { ok: false, error: new WorkflowError(403, 'workflow_same_person', 'you approved an earlier step; someone else must approve this one') }
  }
  if (ADMIN_ROLES.includes(actor.role) || (await matches(tx, actor.id, actor.role, def))) return { ok: true, onBehalfOf: null, self }
  if (req.step === stepNo && req.escalatedStep >= stepNo && actor.role === (def.escalateToRole ?? 'institution_admin')) {
    return { ok: true, onBehalfOf: null, self }
  }
  const given = await rows<{ delegator_id: string; role: string }>(tx, sql`
    select d.delegator_id, u.role from workflow_delegations d join users u on u.id = d.delegator_id
     where d.delegate_id = ${actor.id} and ${activeDelegation(sql`${req.creatorId}`)}
       and u.erased_at is null
     order by d.created_at, d.id`)
  for (const g of given) {
    if (!isStaffRole(g.role) || approvedElsewhere(g.delegator_id)) continue
    if (await matches(tx, g.delegator_id, g.role, def)) {
      return { ok: true, onBehalfOf: g.delegator_id, self }
    }
  }
  return { ok: false, error: new WorkflowError(403, 'forbidden', `approval is for ${describe(def)}`) }
}

const constraintOf = (e: unknown): string => {
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) {
    const c = (x as { constraint?: string }).constraint
    if (c) return c
  }
  return ''
}

async function usedSingleOfficer(tx: Tx, institutionId: string, actor: WfActor, dt: DocType, id: string) {
  await audit(tx, {
    institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: dt.moduleId,
    action: 'sod.single_officer_used', entity: dt.docType, entityId: id,
    reason: 'single-officer mode: approve', detail: { act: 'approve', docType: dt.docType },
  })
}

/** Approve or refuse a request at its current step (decision 535). */
export async function decide(
  tx: Tx,
  institutionId: string,
  actor: WfActor,
  input: { requestId: string; decision: 'approved' | 'rejected'; note?: string; step?: number },
  /** Set only by the module that also carries the act out (`decide_in_module`). Not part of `input`, which holds a user's fields. */
  from: { inModule?: boolean } = {},
): Promise<{ status: string; step: number }> {
  const [row] = await rows<RequestRow>(tx, sql`select ${REQUEST_COLUMNS} from workflow_requests where id = ${input.requestId}::uuid for update`)
  if (!row) throw new WorkflowError(404, 'no_such_request', 'no such request')
  const req = requestOf(row)
  if (req.status !== 'pending' && req.status !== 'approved') {
    throw new WorkflowError(409, 'not_pending', 'this is no longer waiting for a decision')
  }
  const dt = await docType(tx, req.docType)
  // An approval given anywhere else would be recorded and never carried out.
  if (dt.decideInModule && !from.inModule) throw new WorkflowError(409, 'decide_in_module', 'open the proposal and decide it there')
  const st = await stateOf(tx, institutionId, req)
  const note = input.note?.trim() || undefined
  let at = st.step
  if (input.decision === 'rejected') {
    if (!note || note.length < 3 || note.length > 500) throw new WorkflowError(400, 'reason_required', 'say why it is refused')
    if (st.status === 'approved') at = req.steps.length
  }
  if (input.step !== undefined && input.step !== at) {
    throw new WorkflowError(409, 'workflow_moved', 'someone decided this step already; open it again')
  }
  if (input.decision === 'approved' && st.status === 'approved') {
    throw new WorkflowError(409, 'already_approved', 'this is already approved as it stands')
  }
  const may = await mayDecide(tx, institutionId, actor, req, at)
  if (!may.ok) throw may.error
  if (may.self) await usedSingleOfficer(tx, institutionId, actor, dt, req.docId)
  try {
    await tx.execute(sql`
      insert into workflow_decisions (institution_id, request_id, step, decision, decided_by, on_behalf_of, self_ok, note)
      values (${institutionId}::uuid, ${req.id}::uuid, ${at}, ${input.decision}, ${actor.id}, ${may.onBehalfOf}, ${may.self}, ${note ?? null})`)
  } catch (e) {
    const c = constraintOf(e)
    if (c === 'workflow_decider_is_creator') throw new WorkflowError(403, 'separation_of_duties', 'you raised this request, so someone else must decide it')
    if (c === 'workflow_same_person') throw new WorkflowError(403, 'workflow_same_person', 'you approved an earlier step; someone else must approve this one')
    throw e
  }
  let out: { status: RequestStatus; step: number }
  if (input.decision === 'rejected') {
    await tx.execute(sql`update workflow_requests set status = 'rejected', closed_at = now() where id = ${req.id}::uuid`)
    out = { status: 'rejected', step: at }
  } else {
    out = await stateOf(tx, institutionId, { ...req, status: 'pending' })
    await tx.execute(sql`
      update workflow_requests set status = ${out.status}, step_since = case when step <> ${out.step} then now() else step_since end,
             notified_step = case when step > ${out.step} then 0 else notified_step end,
             escalated_step = case when step > ${out.step} then 0 else escalated_step end,
             closed_notified = case when ${st.status} = 'pending' and status = 'approved' then false else closed_notified end,
             step = ${out.step}
       where id = ${req.id}::uuid`)
  }
  await audit(tx, {
    institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: dt.moduleId,
    action: `${req.docType}.${input.decision}`, entity: req.docType, entityId: req.docId,
    reason: note ?? input.decision,
    detail: { requestId: req.id, step: at, steps: req.steps.length, onBehalfOf: may.onBehalfOf },
  })
  return out
}

/** The act an approval allowed has been done: the request is spent. */
export async function markDone(tx: Tx, requestId: string): Promise<void> {
  const done = await rows<{ id: string }>(tx, sql`
    update workflow_requests r set status = 'done', closed_at = now() from workflow_doc_types t
     where r.id = ${requestId}::uuid and r.status in ('pending', 'approved') and t.doc_type = r.doc_type
       and ${EFFECTIVE_STEP} is null returning r.id::text as id`)
  if (done.length === 0) throw new WorkflowError(409, 'not_pending', 'this is no longer waiting for a decision')
}

/**
 * A one-shot act that needs an approval first (decision 539). Go, and the
 * caller acts and then calls `markDone`; or no go, and the caller returns
 * "requested" without acting.
 */
export async function gate(
  tx: Tx,
  institutionId: string,
  actor: WfActor,
  input: { docType: string; docId: string; amountPaise: number; payload: Record<string, unknown>; title: string; link: string },
): Promise<{ go: true; requestId: string | null } | { go: false; requestId: string }> {
  const rule = await ruleFor(tx, input.docType, input.amountPaise)
  if (!rule) return { go: true, requestId: null }
  if (rule.id === null && (await selfOk(tx, institutionId, input.docType))) {
    await usedSingleOfficer(tx, institutionId, actor, await docType(tx, input.docType), input.docId)
    return { go: true, requestId: null }
  }
  const print = fingerprint(input.payload)
  await lockDocument(tx, institutionId, input.docType, input.docId)
  const live = await liveRequest(tx, input.docType, input.docId, true)
  if (live && live.fingerprint === print && (await stateOf(tx, institutionId, live)).status === 'approved') {
    return { go: true, requestId: live.id }
  }
  const req = await openForRule(tx, institutionId, {
    docType: input.docType, docId: input.docId, fingerprint: print, amountPaise: input.amountPaise,
    creatorId: actor.id, title: input.title, link: input.link, payload: input.payload,
  }, live, rule)
  return { go: false, requestId: req.id }
}

export async function decisionsFor(tx: Tx, type: string, id: string) {
  const r = await rows<{ decision: string; note: string | null; created_at: Date; by: string | null; step: number; on_behalf_of: string | null }>(tx, sql`
    select d.decision, d.note, d.created_at, u.name as by, d.step, d.on_behalf_of
      from workflow_decisions d join workflow_requests r on r.id = d.request_id
      left join users u on u.id = d.decided_by
     where r.doc_type = ${type} and r.doc_id = ${id}
     order by d.created_at desc`)
  return r.map((x) => ({ decision: x.decision, note: x.note, createdAt: new Date(x.created_at), by: x.by, step: x.step, onBehalfOf: x.on_behalf_of }))
}

// --- the inbox and the job's queries ----------------------------------------------------

export interface InboxRow {
  requestId: string
  docType: string
  label: string
  title: string
  amountPaise: number
  step: number
  steps: number
  since: Date
  dueAt: Date | null
  overdue: boolean
  onBehalfOf: string | null
  href: string
  decideInModule: boolean
}

/** The oldest 500 requests this person may decide, or the one requested by its page. */
export async function inbox(tx: Tx, institutionId: string, actor: WfActor, requestId?: string): Promise<InboxRow[]> {
  const approvedElsewhere = (who: SQL) => sql`exists (
    select 1 from workflow_decisions a where a.request_id = r.id and a.decision = 'approved'
      and a.step <> e.step and (${who} = a.decided_by or ${who} = a.on_behalf_of)
  )`
  const match = (id: SQL, role: SQL) => sql`case s.def ->> 'kind'
    when 'role' then (${role})::text = s.def ->> 'approver'
    when 'user' then ${id} = s.def ->> 'approver'
    when 'set' then campusos_workflow_in_set(${id}, s.def ->> 'approver')
    else false end`
  const list = await rows<{
    id: string; doc_type: string; label: string; title: string; amount: string; step: number
    steps: number; since: string; due_at: string | null; on_behalf_of: string | null; link: string; decide_in_module: boolean
  }>(tx, sql`
    select r.id, r.doc_type, t.label, t.decide_in_module, r.title, r.amount_paise::text as amount, e.step,
           jsonb_array_length(r.steps) as steps, r.step_since as since,
           r.step_since + make_interval(hours => (s.def ->> 'slaHours')::int) as due_at,
           case when own.allowed then null else cover.delegator_id end as on_behalf_of, r.link
      from workflow_requests r join workflow_doc_types t on t.doc_type = r.doc_type
      cross join lateral (select ${EFFECTIVE_STEP} as step) e
      cross join lateral (select r.steps -> (e.step - 1) as def) s
      cross join lateral (select ${actor.role} in (${ADMIN_SQL}) or ${match(sql`${actor.id}`, sql`${actor.role}`)}
        or (r.step = e.step and r.escalated_step >= e.step
          and ${actor.role} = coalesce(s.def ->> 'escalateToRole', 'institution_admin')) as allowed) own
      left join lateral (
        select d.delegator_id from workflow_delegations d join users u on u.id = d.delegator_id
         where not own.allowed and d.delegate_id = ${actor.id} and ${activeDelegation(sql`r.creator_id`)}
           and u.erased_at is null and u.role in (${STAFF_SQL}) and ${match(sql`u.id`, sql`u.role`)}
           and not ${approvedElsewhere(sql`d.delegator_id`)}
         order by d.created_at, d.id limit 1
      ) cover on true
     where r.institution_id = ${institutionId}::uuid and r.status in ('pending', 'approved') and e.step is not null
       and (r.creator_id <> ${actor.id} or campusos_workflow_self_ok(r.institution_id, t.self_check))
       and not ${approvedElsewhere(sql`${actor.id}`)} and (own.allowed or cover.delegator_id is not null)
       ${requestId === undefined ? sql`` : sql`and r.id = ${requestId}::uuid`}
     order by r.step_since, r.id limit ${requestId === undefined ? 500 : 1}`)
  return list.map((r) => {
    const dueAt = r.due_at === null ? null : new Date(r.due_at)
    return {
      requestId: r.id, docType: r.doc_type, label: r.label, title: r.title, amountPaise: Number(r.amount),
      step: r.step, steps: r.steps, since: new Date(r.since), dueAt, overdue: dueAt !== null && dueAt.getTime() <= Date.now(),
      onBehalfOf: r.on_behalf_of, href: r.link, decideInModule: r.decide_in_module,
    }
  })
}

/** Who can act on a step now, and so who is told about it (decision 540). */
export async function eligiblePeople(tx: Tx, req: Request, stepNo: number): Promise<string[]> {
  const def = req.steps[stepNo - 1]
  if (!def) return []
  const match =
    def.kind === 'role' ? sql`role = ${def.approver}` : def.kind === 'user' ? sql`id = ${def.approver}` : sql`campusos_workflow_in_set(id, ${def.approver})`
  const earlier = new Set(
    (await approvedDecisions(tx, req.id)).filter((d) => d.step !== stepNo).flatMap((d) => [d.decided_by, d.on_behalf_of ?? d.decided_by]),
  )
  const staff = await rows<{ id: string; matched: boolean }>(tx, sql`
    select id, (${match}) as matched from users where erased_at is null and role in (${STAFF_SQL})
      and (role in (${ADMIN_SQL}) or ${match})`)
  const base = staff.map((r) => r.id)
  const delegators = staff.filter((r) => r.matched && r.id !== req.creatorId && !earlier.has(r.id)).map((r) => r.id)
  const delegates = delegators.length === 0 ? [] : (await rows<{ id: string }>(tx, sql`
    select distinct d.delegate_id as id from workflow_delegations d join users u on u.id = d.delegate_id
     where d.delegator_id in (${sql.join(delegators.map((b) => sql`${b}`), sql`, `)}) and u.erased_at is null and u.role in (${STAFF_SQL})
       and ${activeDelegation(sql`${req.creatorId}`)}`)).map((r) => r.id)
  return [...new Set([...base, ...delegates])].filter((id) => id !== req.creatorId && !earlier.has(id)).sort()
}


const SLA_OF_STEP = sql`(steps -> (step - 1) ->> 'slaHours')::int`

/** Pending requests whose current step nobody has been told about yet (oldest 500). */
export async function dueForNotice(tx: Tx): Promise<Request[]> {
  // A change to single-officer mode can reopen a request or move it back to an
  // earlier step. Restart the notice and SLA counters for that step once.
  await tx.execute(sql`
    with changed as (
      select r.id, e.step from workflow_requests r join workflow_doc_types t on t.doc_type = r.doc_type
       cross join lateral (select ${EFFECTIVE_STEP} as step) e
       where r.status in ('pending', 'approved') and e.step is not null and (r.status = 'approved' or e.step <> r.step)
       order by r.step_since, r.id limit 500 for update of r skip locked
    )
    update workflow_requests r set status = 'pending', step = changed.step, step_since = now(),
           notified_step = 0, escalated_step = 0, closed_notified = false
      from changed where r.id = changed.id`)
  return (await rows<RequestRow>(tx, sql`
    select ${REQUEST_COLUMNS} from workflow_requests r
     where status = 'pending' and notified_step < step
       and exists (select from workflow_doc_types t where t.doc_type = r.doc_type and ${EFFECTIVE_STEP} = r.step)
     order by step_since, id limit 500 for update skip locked`)).map(requestOf)
}

/** Pending requests whose step has an SLA, is past it and has not been escalated (oldest 500). */
export async function dueForEscalation(tx: Tx): Promise<Request[]> {
  return (await rows<RequestRow>(tx, sql`
    select ${REQUEST_COLUMNS} from workflow_requests r
     where status = 'pending' and escalated_step < step and ${SLA_OF_STEP} is not null
       and step_since + make_interval(hours => ${SLA_OF_STEP}) <= now()
       and exists (select from workflow_doc_types t where t.doc_type = r.doc_type and ${EFFECTIVE_STEP} = r.step)
     order by step_since, id limit 500 for update skip locked`)).map(requestOf)
}

/** Approved, spent or refused requests whose requester has not been told (oldest 500). */
export async function closedUnnoticed(tx: Tx): Promise<Request[]> {
  return (await rows<RequestRow>(tx, sql`
    select ${REQUEST_COLUMNS} from workflow_requests r where not closed_notified
       and (status in ('done', 'rejected') or (status in ('pending', 'approved') and exists (
              select from workflow_doc_types t where t.doc_type = r.doc_type and ${EFFECTIVE_STEP} is null
            )))
     order by created_at, id limit 500 for update skip locked`)).map(requestOf)
}

export async function markNotified(tx: Tx, id: string, field: 'notified_step' | 'escalated_step', stepNo: number): Promise<void> {
  const column = field === 'notified_step' ? sql`notified_step` : sql`escalated_step`
  await tx.execute(sql`update workflow_requests set ${column} = ${stepNo} where id = ${id}::uuid`)
}

export async function markClosedNotified(tx: Tx, id: string): Promise<void> {
  await tx.execute(sql`update workflow_requests set closed_notified = true where id = ${id}::uuid`)
}
