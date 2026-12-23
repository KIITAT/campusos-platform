import { randomUUID } from 'node:crypto'
import { like, sql } from 'drizzle-orm'
import { endRun, intake, propose, setAgent, startRun, withAi, type ProposalKind } from './ai'
import { authDb, withTenant } from './client'
import { institutions, users } from './schema'
import type { WfActor } from './workflow'

/**
 * For the tests of the assistant's proposals (P2-31b) only: a made-up agent whose "records" are rows of a scratch
 * table. Its command marks them done, through the application, as a module's ordinary command would.
 */
export const AGENT = 'test_agent'
export const KIND = `ai_${AGENT}`
export const aiUrl = process.env.AI_DATABASE_URL ?? (() => {
  const u = new URL(process.env.DATABASE_URL!)
  u.username = 'campusos_ai'
  u.password = 'campusos_ai'
  return u.href
})()

export interface Office { id: string; admin: WfActor; admin2: WfActor; clerk: WfActor }

export function fixtures(prefix: string) {
  const table = sql.identifier(`ai_scratch_${prefix}`)
  let n = 0

  const kind: ProposalKind = {
    kind: KIND,
    valid: (p) => Array.isArray(p.command.ids),
    title: (p) => `Mark ${p.inputs.length} record(s)`,
    link: (id) => `/m/core/ai?id=${id}`,
    amountPaise: (p) => (p.inputs as { amount: number }[]).reduce((sum, i) => sum + i.amount, 0),
    touches: (command) => command.ids as string[],
    rebuild: async (tx, command) => {
      const found: unknown[] = []
      for (const id of command.ids as string[]) {
        const [r] = ((await tx.execute(sql`select id, amount::int as amount, done from ${table} where id = ${id} for update`)) as unknown as { rows: unknown[] }).rows
        found.push(r ?? null)
      }
      return found
    },
    carryOut: async () => undefined,
  }
  /** The kind with a command that marks its records, as the given institution. */
  const marking = (institutionId: string): ProposalKind => ({
    ...kind,
    carryOut: async (_actor, command) => {
      await withTenant(institutionId, async (tx) => {
        for (const id of command.ids as string[]) await tx.execute(sql`update ${table} set done = true where id = ${id}`)
      })
    },
  })

  const setup = async () => {
    await authDb.delete(institutions).where(like(institutions.slug, `${prefix}-%`))
    await authDb.execute(sql`drop table if exists ${table}`)
    await authDb.execute(sql`create table ${table} (id text primary key, amount bigint not null, done boolean not null default false)`)
    await authDb.execute(sql`grant select, insert, update on ${table} to campusos_app`)
    await authDb.execute(sql`
      insert into workflow_doc_types (doc_type, module_id, label, mandatory, self_check, decide_in_module)
      values (${KIND}, 'core', 'Test proposals', true, null, true) on conflict (doc_type) do nothing`)
  }
  const teardown = async () => {
    await authDb.delete(institutions).where(like(institutions.slug, `${prefix}-%`))
    await authDb.execute(sql`delete from workflow_doc_types where doc_type = ${KIND}`)
    await authDb.execute(sql`drop table if exists ${table}`)
  }

  /** An institution with three people of the office; the switch is on unless said otherwise. */
  const office = async (on = true): Promise<Office> => {
    const [i] = await authDb.insert(institutions).values({ slug: `${prefix}-${++n}`, name: `ai ${n}`, allowedEmailDomains: [] }).returning({ id: institutions.id })
    const make = async (name: string, role: 'institution_admin' | 'accounts_staff'): Promise<WfActor> => {
      const email = `${name}@${prefix}${n}.test`
      const [u] = await authDb.insert(users).values({ email, institutionId: i!.id, role, name }).returning({ id: users.id })
      return { id: u!.id, email, role }
    }
    const f = { id: i!.id, admin: await make('admin', 'institution_admin'), admin2: await make('admin2', 'institution_admin'), clerk: await make('clerk', 'accounts_staff') }
    if (on) await setAgent(f.id, f.admin, { agent: AGENT, enabled: true })
    return f
  }

  const record = async (amount: number) => {
    const id = randomUUID()
    await authDb.execute(sql`insert into ${table} (id, amount) values (${id}, ${amount})`)
    return { id, amount, done: false }
  }
  const change = (id: string, amount: number) => authDb.execute(sql`update ${table} set amount = ${amount} where id = ${id}`)
  const isDone = async (id: string) => (await authDb.execute(sql`select done from ${table} where id = ${id}`)).rows[0]!.done as boolean

  const start = (f: Office, by: WfActor = f.clerk) =>
    withTenant(f.id, (tx) => startRun(tx, f.id, by, { agent: AGENT, trigger: 'person', codeVersion: 'test/1' }))
  const end = (f: Office, runId: string) => withTenant(f.id, (tx) => endRun(tx, runId, 'finished', 'done'))
  type Record_ = Awaited<ReturnType<typeof record>>
  /** As the assistant's login: one proposal about some records. */
  const say = (f: Office, runId: string, records: Record_[], subject: string = records[0]!.id, inputs: unknown[] = records) =>
    withAi(f.id, (ai) => propose(ai, { institutionId: f.id, runId, agent: AGENT, subject, inputs, command: { ids: records.map((r) => r.id) }, reason: 'because', codeVersion: 'test/1' }))
  const take = (f: Office) => withTenant(f.id, (tx) => intake(tx, f.id, kind))
  const proposals = async (f: Office) => (await authDb.execute(sql`
    select id::text as id, subject, status, request_id::text as "requestId" from ai_proposals where institution_id = ${f.id}::uuid order by created_at, id`))
    .rows as { id: string; subject: string; status: string; requestId: string | null }[]

  /** A record, a finished run by the clerk, and its proposal waiting for approval. */
  const waiting = async (f: Office, amount = 100) => {
    const r = await record(amount)
    const run = await start(f)
    await say(f, run, [r])
    await take(f)
    await end(f, run)
    const p = (await proposals(f)).find((x) => x.subject === r.id)!
    return { record: r, id: p.id, requestId: p.requestId! }
  }

  return { kind, marking, setup, teardown, office, record, change, isDone, start, end, say, take, proposals, waiting }
}
