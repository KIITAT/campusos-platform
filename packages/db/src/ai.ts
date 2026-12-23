import { createHash } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql, type SQL } from 'drizzle-orm'
import { Pool } from 'pg'
import { audit } from './audit'
import { withTenant, withTenantBatch } from './client'
import { dbTlsOptions } from './db-tls'
import type { Tx, WfActor } from './workflow'

/**
 * Proposals by the assistant's own database login (P2-31, decisions D2520 to D2549).
 * `withAi` is the only way to that login. Use only the transaction it hands over: `withTenant` inside it is the
 * application's login, not the assistant's. No function here lets the assistant decide or carry out anything.
 */
type Global = { __campusosAiPool?: Pool }
const g = globalThis as Global

export function publishAiPool(url: string): void {
  g.__campusosAiPool ??= new Pool({ connectionString: url, ssl: dbTlsOptions(process.env, url), max: 2, connectionTimeoutMillis: 5000, statement_timeout: 20000, application_name: 'campusos-ai' })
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
