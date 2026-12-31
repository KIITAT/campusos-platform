import { createHash } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql, type SQL } from 'drizzle-orm'
import { Pool } from 'pg'
import { audit } from './audit'
import { withTenant, withTenantBatch } from './client'
import { dbTlsOptions } from './db-tls'
import { decide, docType, markDone, openRequest, withdrawRequest, type Tx, type WfActor } from './workflow'

/**
 * Proposals by the assistant's own database login (P2-31, decisions D2520 to D2549).
 * `withAi` is the only way to that login. Use only the transaction it hands over: `withTenant` inside it is the
 * application's login, not the assistant's. No function here lets the assistant decide or carry out anything.
 */
type Global = { __campusosAiPool?: Pool }
const g = globalThis as Global

export function publishAiPool(url: string): void {
  g.__campusosAiPool ??= new Pool({ connectionString: url, ssl: dbTlsOptions(process.env, url), max: 2, connectionTimeoutMillis: 5000, statement_timeout: 20000, application_name: 'campusos-ai' })
    // pg-pool removes its idle listener while the client is checked out, as `withAi` holds it (NEW-2885).
    .on('connect', (client) => client.on('error', () => {}))
  // An idle connection the server drops (restart, failover) is reported here; unheard, it ends the process (NEW-2053).
  // The pool makes a new one at the next run.
  if (g.__campusosAiPool.listenerCount('error') === 0) g.__campusosAiPool.on('error', (e: Error & { code?: string }) => console.error(`the assistant's database connection was lost (${e.code ?? 'no code'})`))
}
export const aiPoolPublished = (): boolean => g.__campusosAiPool !== undefined
export async function closeAiPool(): Promise<void> {
  const pool = g.__campusosAiPool
  g.__campusosAiPool = undefined
  await pool?.end()
}

export class AiError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string) {
    super(message)
    this.name = 'AiError'
  }
}
export const AI_NOT_SET_UP = 'The assistant\'s database login is not set up on this server. Ask whoever runs the server to follow "AI proposals" in the installation guide.'

const aiDb = () => {
  if (!g.__campusosAiPool) throw new AiError(409, 'ai_not_set_up', AI_NOT_SET_UP)
  return drizzle(g.__campusosAiPool)
}
export type AiTx = Parameters<Parameters<ReturnType<typeof aiDb>['transaction']>[0]>[0]

export async function withAi<T>(institutionId: string, fn: (ai: AiTx) => Promise<T>): Promise<T> {
  return aiDb().transaction(async (ai) => {
    await ai.execute(sql`select set_config('app.institution_id', ${institutionId}, true)`)
    return fn(ai)
  })
}

async function rows<T>(tx: Tx, q: SQL): Promise<T[]> {
  return ((await tx.execute(q)) as unknown as { rows: T[] }).rows
}

/** SHA-256 over JSON with sorted keys (D2533). */
export function digestOf(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canonical)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)]))
        : v
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

export interface AgentState { ready: boolean; enabled: boolean; updatedBy: string | null }
export async function agentState(tx: Tx, agent: string): Promise<AgentState> {
  const [role] = await rows<{ ready: boolean }>(tx, sql`
    select coalesce((select r.rolcanlogin and not r.rolsuper and not r.rolbypassrls
                            and has_any_column_privilege(r.oid, 'public.ai_proposals', 'INSERT')
                       from pg_roles r where r.rolname = 'campusos_ai'), false) as ready`)
  const [row] = await rows<{ enabled: boolean; updated_by: string }>(tx, sql`select enabled, updated_by from ai_settings where agent = ${agent}`)
  return { ready: role!.ready, enabled: row?.enabled ?? false, updatedBy: row?.updated_by ?? null }
}

export async function setAgent(institutionId: string, actor: WfActor, input: { agent: string; enabled: boolean }): Promise<void> {
  if (actor.role !== 'institution_admin' && actor.role !== 'super_admin') throw new AiError(403, 'forbidden', 'not permitted')
  await withTenant(institutionId, async (tx) => {
    if (input.enabled && !(await agentState(tx, input.agent)).ready) throw new AiError(409, 'ai_not_set_up', AI_NOT_SET_UP)
    await tx.execute(sql`
      insert into ai_settings (institution_id, agent, enabled, updated_by) values (${institutionId}::uuid, ${input.agent}, ${input.enabled}, ${actor.id})
      on conflict (institution_id, agent) do update set enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now()`)
    await audit(tx, { institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: 'core', action: input.enabled ? 'ai.switched_on' : 'ai.switched_off',
      entity: 'ai_agent', entityId: input.agent, reason: input.enabled ? 'switched on' : 'switched off' })
  })
}

export interface RunInput { agent: string; trigger: 'person' | 'schedule'; codeVersion: string; model?: { name: string; digest: string } }
/** Written and committed by the application before the assistant's login does anything. */
export async function startRun(tx: Tx, institutionId: string, startedBy: { id: string; email?: string | null }, input: RunInput): Promise<string> {
  if (!(await agentState(tx, input.agent)).enabled) throw new AiError(409, 'ai_off', 'switch this agent on first')
  await tx.execute(sql`
    update ai_runs set status = 'failed', outcome = 'stopped', finished_at = now()
     where agent = ${input.agent} and status = 'running' and created_at < now() - interval '1 hour'`)
  const [run] = await rows<{ id: string }>(tx, sql`
    insert into ai_runs (institution_id, agent, trigger_kind, started_by, code_version, model, model_digest)
    values (${institutionId}::uuid, ${input.agent}, ${input.trigger}, ${startedBy.id}, ${input.codeVersion}, ${input.model?.name ?? null}, ${input.model?.digest ?? null})
    on conflict do nothing returning id::text as id`)
  if (!run) throw new AiError(409, 'ai_running', 'a run of this agent is still going')
  await audit(tx, { institutionId, actorId: startedBy.id, actorEmail: startedBy.email ?? null, moduleId: 'core', action: 'ai.run_started',
    entity: 'ai_run', entityId: run.id, reason: input.trigger === 'person' ? 'started by a person' : 'nightly run', detail: { agent: input.agent, codeVersion: input.codeVersion, model: input.model ?? null } })
  return run.id
}
export async function endRun(tx: Tx, runId: string, status: 'finished' | 'failed', outcome: string, proposals = 0): Promise<void> {
  await tx.execute(sql`update ai_runs set status = ${status}, outcome = ${outcome}, proposals = ${proposals}, finished_at = now() where id = ${runId}::uuid and status = 'running'`)
}

export interface Proposal { id: string; kind: string; subject: string; inputs: unknown[]; inputsDigest: string; command: Record<string, unknown>; reason: string; status: string; requestId: string | null }
/** As the assistant's login. The same proposal twice is one row (D2538). */
export async function propose(ai: AiTx, p: { institutionId: string; runId: string; agent: string; subject: string; inputs: unknown[]; command: Record<string, unknown>; reason: string; codeVersion: string }): Promise<void> {
  await ai.execute(sql`
    insert into ai_proposals (institution_id, run_id, kind, subject, inputs, inputs_digest, command, reason, code_version)
    values (${p.institutionId}::uuid, ${p.runId}::uuid, ${'ai_' + p.agent}, ${p.subject}, ${JSON.stringify(p.inputs)}::jsonb,
            ${digestOf({ inputs: p.inputs, command: p.command })}, ${JSON.stringify(p.command)}::jsonb, ${p.reason}, ${p.codeVersion})
    on conflict do nothing`)
}

/** What a module says about its proposals. `rebuild` locks the rows it reads and returns them in the shape of `inputs`. */
export interface ProposalKind {
  kind: string
  valid: (p: Proposal) => boolean
  title: (p: Proposal) => string
  link: (id: string) => string
  amountPaise: (p: Proposal) => number
  rebuild: (tx: Tx, command: Record<string, unknown>) => Promise<unknown[]>
  /** The records a command acts on; an older open proposal that shares one is withdrawn. */
  touches: (command: Record<string, unknown>) => string[]
  /**
   * Intake holds what all new proposals touch, in one statement and in the order the module's other writers use,
   * before it looks at the first: taken proposal by proposal, two writers can wait for each other (NEW-2050).
   */
  lock?: (tx: Tx, touched: string[]) => Promise<void>
  /** The module's ordinary command, as the approver. It opens its own `withTenant`, which joins the batch. */
  carryOut: (actor: WfActor, command: Record<string, unknown>) => Promise<void>
}

const COLUMNS = sql`p.id::text as id, p.kind, p.subject, p.inputs, p.inputs_digest as "inputsDigest", p.command, p.reason, p.status, p.request_id::text as "requestId"`
const close = (tx: Tx, id: string, status: string) => tx.execute(sql`update ai_proposals set status = ${status}, closed_at = now() where id = ${id}::uuid`)
const fresh = async (tx: Tx, kind: ProposalKind, p: Proposal) =>
  digestOf({ inputs: await kind.rebuild(tx, p.command), command: p.command }) === p.inputsDigest

/**
 * The switch, locked until the transaction ends: a switch-off at the same moment waits for us, or has won. Taken before
 * any other lock and before any audit row, in the order `setAgent` uses.
 */
async function switchedOn(tx: Tx, kind: string): Promise<boolean> {
  const [row] = await rows<{ enabled: boolean }>(tx, sql`select enabled from ai_settings where agent = ${kind.slice('ai_'.length)} for share`)
  return row?.enabled ?? false
}

/** Trouble with the database itself (deadlock, timeout, lost connection, no room), which says nothing about a proposal. */
const databaseTrouble = (e: unknown): boolean => {
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) {
    const code = (x as { code?: unknown }).code
    if (typeof code === 'string' && /^(08|40|53|55|57|58|XX)[0-9A-Z]{3}$/.test(code)) return true
  }
  return false
}

/** An older proposal that this version of its agent cannot read touches nothing. */
const touchedBy = (kind: ProposalKind, command: Record<string, unknown>): string[] => {
  try {
    return kind.touches(command)
  } catch {
    return []
  }
}

/** As the application, after the assistant's transaction committed. Checks what was proposed and asks for approval. */
export async function intake(tx: Tx, institutionId: string, kind: ProposalKind): Promise<number> {
  if (!(await switchedOn(tx, kind.kind))) return 0 // they stay 'new' until the agent is on again
  if (!(await docType(tx, kind.kind)).mandatory) throw new Error(`${kind.kind} must be a mandatory document type`)
  // The same order as decideProposal: proposals first, then the records they rest on.
  await tx.execute(sql`select id from ai_proposals where kind = ${kind.kind} and status in ('new', 'waiting') order by id for update`)
  const waiting = await rows<Proposal & { startedBy: string }>(tx, sql`
    select ${COLUMNS}, r.started_by as "startedBy" from ai_proposals p join ai_runs r on r.id = p.run_id
     where p.kind = ${kind.kind} and p.status = 'new' order by p.created_at, p.id for update of p`)
  await kind.lock?.(tx, waiting.flatMap((p) => touchedBy(kind, p.command)))
  let opened = 0
  for (const p of waiting) {
    if (opened >= 100) break // the rest stay 'new'; the next intake takes them
    const note = (sp: Tx, action: string, reason: string, id = p.id, detail?: Record<string, unknown>) =>
      audit(sp, { institutionId, actorId: null, actorEmail: 'ai intake', moduleId: 'core', action: `${p.kind}.${action}`, entity: p.kind, entityId: id, reason, detail })
    const takeIn = async (sp: Tx): Promise<boolean> => {
      if (!kind.valid(p) || digestOf({ inputs: p.inputs, command: p.command }) !== p.inputsDigest || !(await fresh(sp, kind, p))) return false
      // Batches of one run share no line, so a proposal opened in this intake is not withdrawn by the next one.
      const mine = new Set(kind.touches(p.command))
      const older = (await rows<{ id: string; subject: string; command: Record<string, unknown> }>(sp, sql`
        select id::text as id, subject, command from ai_proposals where kind = ${p.kind} and status = 'waiting' order by id for update`))
        .filter((o) => o.subject === p.subject || touchedBy(kind, o.command).some((x) => mine.has(x)))
      for (const o of older) {
        await withdrawRequest(sp, p.kind, o.id)
        await close(sp, o.id, 'withdrawn')
        await note(sp, 'withdrawn', 'replaced by a newer proposal', o.id, { by: p.id })
      }
      const request = await openRequest(sp, institutionId, { docType: p.kind, docId: p.id, fingerprint: p.inputsDigest, amountPaise: kind.amountPaise(p), creatorId: p.startedBy, title: kind.title(p), link: kind.link(p.id) })
      await sp.execute(sql`update ai_proposals set status = 'waiting', request_id = ${request!.id}::uuid where id = ${p.id}::uuid`)
      return true
    }
    // A savepoint each: one that cannot be read is closed, and does not take the others with it.
    let taken = false
    await tx.execute(sql`savepoint ai_intake`)
    try {
      taken = await takeIn(tx)
      await tx.execute(sql`release savepoint ai_intake`)
    } catch (e) {
      if (databaseTrouble(e)) throw e
      await tx.execute(sql`rollback to savepoint ai_intake`)
      await tx.execute(sql`release savepoint ai_intake`)
    }
    if (taken) {
      opened++
    } else {
      await close(tx, p.id, 'invalid')
      await note(tx, 'invalid', 'the proposal does not agree with the records')
    }
  }
  return opened
}

const refusalOf = (e: unknown) => {
  const x = e as { status?: unknown; code?: unknown; message?: unknown }
  return typeof x?.status === 'number' && x.status >= 400 && x.status < 500 && typeof x.code === 'string' ? { code: x.code } : null
}

export async function decideProposal(institutionId: string, actor: WfActor, kind: ProposalKind, input: { proposalId: string; decision: 'approved' | 'rejected'; note?: string; step?: number }): Promise<{ notice: string }> {
  let phase: 'decide' | 'stale' | 'command' = 'decide'
  const after = (action: string, reason: string, detail: Record<string, unknown>, work: (tx: Tx) => Promise<unknown> = async () => undefined) =>
    withTenant(institutionId, async (tx) => {
      await work(tx)
      await audit(tx, { institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: 'core', action: `${kind.kind}.${action}`, entity: kind.kind, entityId: input.proposalId, reason, detail })
    })
  try {
    return await withTenantBatch(institutionId, async () => {
      const step = await withTenant(institutionId, async (tx) => {
        const on = input.decision === 'approved' && (await switchedOn(tx, kind.kind))
        const [p] = await rows<Proposal>(tx, sql`select ${COLUMNS} from ai_proposals p where p.id = ${input.proposalId}::uuid and p.kind = ${kind.kind} for update`)
        if (!p) throw new AiError(404, 'no_such_proposal', 'no such proposal')
        if (p.status !== 'waiting') throw new AiError(409, 'already_decided', 'this proposal was already decided')
        if (input.decision === 'approved' && !on) throw new AiError(409, 'ai_off', 'this agent is switched off, so nothing it proposed can be approved; it can still be refused')
        const out = await decide(tx, institutionId, actor, { requestId: p.requestId!, decision: input.decision, note: input.note, step: input.step }, { inModule: true })
        if (input.decision === 'rejected') { await close(tx, p.id, 'refused'); return { p, done: true } }
        phase = 'stale'
        if (!(await fresh(tx, kind, p))) throw new AiError(409, 'ai_stale', 'the records changed after this was proposed, so nothing was done; run the agent again')
        return { p, done: out.status !== 'approved' }
      })
      if (input.decision === 'rejected') return { notice: 'Refused.' }
      if (step.done) return { notice: 'Approved. The next person can now decide.' }
      phase = 'command'
      await kind.carryOut(actor, step.p.command)
      await withTenant(institutionId, async (tx) => {
        await markDone(tx, step.p.requestId!)
        await close(tx, step.p.id, 'carried_out')
        await audit(tx, { institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: 'core', action: `${kind.kind}.carried_out`, entity: kind.kind, entityId: step.p.id, reason: input.note?.trim() || 'approved', detail: { requestId: step.p.requestId, inputsDigest: step.p.inputsDigest } })
      })
      return { notice: 'Approved and carried out.' }
    })
  } catch (e) {
    if (e instanceof AiError && e.code === 'ai_stale') {
      await after('stale', 'the records changed after the proposal', {}, async (tx) => {
        const [p] = await rows<Proposal>(tx, sql`select ${COLUMNS} from ai_proposals p where p.id = ${input.proposalId}::uuid and p.status = 'waiting' for update`)
        if (!p) return
        await withdrawRequest(tx, p.kind, p.id)
        await close(tx, p.id, 'stale')
      })
    } else if ((phase as string) === 'command') {
      const refusal = refusalOf(e)
      // The person sees what happened to the command, also when this row cannot be written.
      await after('command_refused', refusal ? 'the module refused the command' : 'the command failed', refusal ?? { code: 'unexpected' }).catch(() => undefined)
    }
    throw e
  }
}
