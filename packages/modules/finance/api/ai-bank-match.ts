import { sql } from 'drizzle-orm'
import { enqueueJob, withTenant, type JobTransaction } from '@campusos/db'
import {
  AiError, agentState, aiPoolPublished, decideProposal, endRun, intake, propose, setAgent, startRun, withAi,
  type AiTx, type ProposalKind,
} from '@campusos/db/ai'
import * as wf from '@campusos/db/workflow'
import * as z from 'zod'
import { matchLine } from './bank'
import { FinanceError, named, requireConfigure, requireOperate, requireRead, type Actor } from './core'
import { daysBetween } from './numbers'

/**
 * The bank matching agent (P2-31, decisions D2541 and D2542): no model. It reads ids, dates, amounts and states
 * with the assistant's own login, proposes the pairs that can mean one thing only, and `matchLine` carries an
 * approved proposal out as the person who approved it.
 */

export const AGENT = 'bank_match'
export const CODE_VERSION = 'bank_match/1'
export const JOB = 'finance.ai-bank-match'
const WINDOW_DAYS = 30
const PAIRS = 50
const PROPOSALS = 10
/** The database takes no more from one run (core 0028). */
const PER_RUN = 1000

const command = z.object({ bankAccountId: z.uuid(), pairs: z.array(z.object({ lineId: z.uuid(), glLineId: z.uuid() }).strict()).min(1).max(PAIRS) }).strict()

const money = z.number().int().nonnegative()
/** What an approver may be asked to approve: the line open, the posting unclaimed and not reversed, the same money. */
const inputSchema = z.object({
  lineId: z.uuid(), day: z.iso.date(), depositPaise: money, withdrawalPaise: money, status: z.literal('unmatched'),
  glLineId: z.uuid(), postingDay: z.iso.date(), debitPaise: money, creditPaise: money, claimed: z.literal(false), reversed: z.literal(false),
}).strict().refine((i) => (i.depositPaise > 0) !== (i.withdrawalPaise > 0) && (i.depositPaise > 0 ? i.debitPaise === i.depositPaise : i.creditPaise === i.withdrawalPaise))

type Line = { id: string; day: string; deposit: number; withdrawal: number }
type Posting = { id: string; day: string; debit: number; credit: number; reversed?: boolean }

/** One of these per pair, the same from the assistant's login and from the application's. */
const input = (l: Line, g: Posting) => ({
  lineId: l.id, day: l.day, depositPaise: l.deposit, withdrawalPaise: l.withdrawal, status: 'unmatched',
  glLineId: g.id, postingDay: g.day, debitPaise: g.debit, creditPaise: g.credit, claimed: false, reversed: false,
})

/**
 * Pairs where the line fits one posting only and the posting fits that line only. A reversed entry or a reversal
 * whose partner is matched still competes, as in automatic matching, and is never proposed itself.
 */
export function onlyPairs(lines: Line[], postings: Posting[]): [Line, Posting][] {
  // By direction and amount first, so that dates are compared only where the money already agrees.
  const moved = <T>(rows: T[], key: (row: T) => string) => rows.reduce((map, row) => {
    const k = key(row)
    const group = map.get(k)
    if (group) group.push(row)
    else map.set(k, [row])
    return map
  }, new Map<string, T[]>())
  const lineKey = (l: Line) => (l.deposit > 0 ? `in${l.deposit}` : `out${l.withdrawal}`)
  const byPosting = moved(postings, (g) => (g.debit > 0 ? `in${g.debit}` : `out${g.credit}`))
  const byLine = moved(lines, lineKey)
  const near = (l: Line, g: Posting) => Math.abs(daysBetween(g.day, l.day)) <= WINDOW_DAYS
  return lines.flatMap((l) => {
    const mine = (byPosting.get(lineKey(l)) ?? []).filter((g) => near(l, g))
    const only = mine.length === 1 ? mine[0]! : null
    return only && !only.reversed && byLine.get(lineKey(l))!.filter((o) => near(o, only)).length === 1 ? [[l, only] as [Line, Posting]] : []
  })
}

/**
 * Which entries are a reversal or reversed, and which of those to leave out: the rule of `unclaimed` in bank.ts
 * (an entry and its reversal, neither matched, are left for a person). Read as sets, once a run: a subquery per
 * posting does not finish on a large book.
 */
export function reversalSets(reversals: { id: string; of: string }[], matched: Set<string>) {
  const reversed = new Set<string>()
  const skip = new Set<string>()
  for (const r of reversals) {
    reversed.add(r.id).add(r.of)
    if (!matched.has(r.id)) skip.add(r.of)
    if (!matched.has(r.of)) skip.add(r.id)
  }
  return { reversed, skip }
}
const isReversed = sql`(e.reversal_of is not null or exists (select 1 from finance_journal_entries r where r.reversal_of = e.id))`

async function look(ai: AiTx, institutionId: string, runId: string): Promise<void> {
  const list = async <T>(q: ReturnType<typeof sql>) => (await ai.execute(q)).rows as T[]
  const accounts = await list<{ id: string; account: string }>(sql`
    select id::text as id, account_id::text as account from finance_bank_accounts where archived_at is null order by id`)
  const reversals = await list<{ id: string; of: string }>(sql`select id::text as id, reversal_of::text as of from finance_journal_entries where reversal_of is not null`)
  const matched = await list<{ id: string }>(sql`
    select distinct g.entry_id::text as id from finance_bank_statement_lines s join finance_journal_lines g on g.id = s.matched_line_id`)
  const { reversed, skip } = reversalSets(reversals, new Set(matched.map((m) => m.id)))
  let made = 0
  for (const bank of accounts) {
    const lines = (await list<{ id: string; day: string; deposit: string; withdrawal: string }>(sql`
      select id::text as id, txn_date::text as day, deposit_paise::text as deposit, withdrawal_paise::text as withdrawal
        from finance_bank_statement_lines where bank_account_id = ${bank.id}::uuid and status = 'unmatched' order by txn_date, id`))
      .map((l) => ({ ...l, deposit: Number(l.deposit), withdrawal: Number(l.withdrawal) }))
    if (lines.length === 0) continue
    const postings = (await list<{ id: string; entry: string; day: string; debit: string; credit: string }>(sql`
      select g.id::text as id, e.id::text as entry, e.posting_date::text as day, g.debit_paise::text as debit, g.credit_paise::text as credit
        from finance_journal_lines g join finance_journal_entries e on e.id = g.entry_id
       where g.account_id = ${bank.account}::uuid and e.posting_date between ${lines[0]!.day}::date - ${WINDOW_DAYS}::int and ${lines.at(-1)!.day}::date + ${WINDOW_DAYS}::int
         and not exists (select 1 from finance_bank_statement_lines s where s.matched_line_id = g.id)
       order by e.posting_date, g.id`))
      .filter((g) => !skip.has(g.entry))
      .map((g) => ({ id: g.id, day: g.day, debit: Number(g.debit), credit: Number(g.credit), reversed: reversed.has(g.entry) }))
    const pairs = onlyPairs(lines, postings)
    for (let n = 0; n < PROPOSALS && n * PAIRS < pairs.length && made < PER_RUN; n++, made++) {
      const part = pairs.slice(n * PAIRS, (n + 1) * PAIRS)
      await propose(ai, {
        institutionId, runId, agent: AGENT, subject: `${bank.id}:${part[0]![0].id}`, codeVersion: CODE_VERSION,
        inputs: part.map(([l, g]) => input(l, g)),
        command: { bankAccountId: bank.id, pairs: part.map(([l, g]) => ({ lineId: l.id, glLineId: g.id })) },
        reason: `${part.length} bank line(s) each fit exactly one entry in the books: same amount, same direction, at most ${WINDOW_DAYS} days apart, and nothing else fits either.`,
      })
    }
  }
}

export const bankMatchKind: ProposalKind = {
  kind: `ai_${AGENT}`,
  // Refuses everything on which `rebuild`, `touches`, `title` or `amountPaise` could throw or mislead.
  valid: (p) => {
    const c = command.safeParse(p.command)
    const i = z.array(inputSchema).safeParse(p.inputs)
    if (!c.success || !i.success) return false
    const { pairs, bankAccountId } = c.data
    return p.subject === `${bankAccountId}:${pairs[0]!.lineId}` && i.data.length === pairs.length &&
      pairs.every((x, n) => i.data[n]!.lineId === x.lineId && i.data[n]!.glLineId === x.glLineId) &&
      new Set(pairs.map((x) => x.lineId)).size === pairs.length && new Set(pairs.map((x) => x.glLineId)).size === pairs.length
  },
  touches: (raw) => command.parse(raw).pairs.map((p) => p.lineId),
  title: (p) => `Match ${p.inputs.length} bank line(s) to the books`,
  link: (id) => `/m/finance/ai-proposal?id=${id}`,
  amountPaise: (p) => (p.inputs as ReturnType<typeof input>[]).reduce((sum, i) => sum + i.depositPaise + i.withdrawalPaise, 0),
  rebuild: async (tx, raw) => {
    const { pairs, bankAccountId } = command.parse(raw)
    const list = (ids: string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)
    // Every row the match relies on, lines first as matching and deleting a statement do. FOR UPDATE, so that a
    // reversal and another match, which take only the foreign key's KEY SHARE lock, wait until this is done.
    await tx.execute(sql`select id from finance_bank_statement_lines where id in (${list(pairs.map((p) => p.lineId))}) order by txn_date, seq for update`)
    await tx.execute(sql`select g.id from finance_journal_lines g join finance_journal_entries e on e.id = g.entry_id
      where g.id in (${list(pairs.map((p) => p.glLineId))}) order by g.id for update of g, e`)
    const found: unknown[] = []
    for (const p of pairs) {
      const [r] = ((await tx.execute(sql`
        select l.id::text as "lineId", l.txn_date::text as day, l.deposit_paise::text as deposit, l.withdrawal_paise::text as withdrawal, l.status,
               g.id::text as "glLineId", e.posting_date::text as "postingDay", g.debit_paise::text as debit, g.credit_paise::text as credit,
               exists (select 1 from finance_bank_statement_lines s where s.matched_line_id = g.id) as claimed, ${isReversed} as reversed
          from finance_bank_statement_lines l
          join finance_bank_accounts b on b.id = l.bank_account_id
          join finance_journal_lines g on g.id = ${p.glLineId}::uuid and g.account_id = b.account_id
          join finance_journal_entries e on e.id = g.entry_id
         where l.id = ${p.lineId}::uuid and l.bank_account_id = ${bankAccountId}::uuid`)) as unknown as { rows: Record<string, string | boolean>[] }).rows
      found.push(r ? { lineId: r.lineId, day: r.day, depositPaise: Number(r.deposit), withdrawalPaise: Number(r.withdrawal), status: r.status,
        glLineId: r.glLineId, postingDay: r.postingDay, debitPaise: Number(r.debit), creditPaise: Number(r.credit), claimed: r.claimed, reversed: r.reversed } : null)
    }
    return found
  },
  carryOut: async (actor, raw) => {
    for (const pair of command.parse(raw).pairs) await matchLine(actor as Actor, pair)
  },
}

const queue = async (tx: JobTransaction, institutionId: string, by: { id: string; email?: string | null }, trigger: 'person' | 'schedule', runAs: string) => {
  const runId = await startRun(tx, institutionId, by, { agent: AGENT, trigger, codeVersion: CODE_VERSION })
  await enqueueJob(tx, { institutionId, actorId: runAs, kind: JOB, dedupeKey: `${JOB}:${runId}`, payload: { runId } })
}

/**
 * The shared code's refusals as the books' own, so the host answers with their status and words. Kept here:
 * `core.ts` is bundled into other modules, which must not need the newer host.
 */
const told = <T>(fn: () => Promise<T>) => named(() => fn().catch((e: unknown) => {
  if (e instanceof AiError) throw new FinanceError(e.status, e.code, e.message)
  throw e
}))

export async function runNow(actor: Actor) {
  const tenant = requireOperate(actor)
  await told(() => withTenant(tenant, async (tx) => queue(tx, tenant, actor, 'person', actor.id)))
  return { notice: 'Started. Proposals appear here in a minute or two.' }
}

/** Started in the name of whoever switched the agent on, who cannot approve what it finds (D2528). The job itself runs as the nightly actor, so it goes on when that person leaves. */
export async function runNightly(actor: Actor, tx: JobTransaction) {
  const tenant = requireOperate(actor)
  const { ready, enabled, updatedBy } = await agentState(tx, AGENT)
  if (!ready || !enabled || !updatedBy) return { started: false }
  try {
    await queue(tx, tenant, { id: updatedBy }, 'schedule', actor.id)
  } catch (e) {
    // Somebody's run by hand is still going; tonight needs no second one.
    if (e instanceof AiError && e.code === 'ai_running') return { started: false }
    throw e
  }
  return { started: true }
}

export async function runJob(actor: Actor, tx: JobTransaction, payload: Record<string, unknown>) {
  const tenant = requireOperate(actor)
  const { runId } = z.object({ runId: z.uuid() }).parse(payload)
  if (!aiPoolPublished()) {
    await endRun(tx, runId, 'failed', 'not_set_up')
    return { proposals: 0 }
  }
  if (!(await agentState(tx, AGENT)).enabled) {
    await endRun(tx, runId, 'failed', 'switched_off')
    return { proposals: 0 }
  }
  // Another connection: this transaction holds no lock on a run or the switch and has written no audit row yet.
  await withAi(tenant, (ai) => look(ai, tenant, runId))
  const proposals = await intake(tx, tenant, bankMatchKind)
  await endRun(tx, runId, 'finished', 'done', proposals)
  return { proposals }
}

export const switchSchema = z.object({ enabled: z.enum(['on', 'off']) })
export async function switchAgent(actor: Actor, body: unknown) {
  const tenant = requireConfigure(actor)
  const { enabled } = switchSchema.parse(body)
  await told(() => setAgent(tenant, actor, { agent: AGENT, enabled: enabled === 'on' }))
  return { notice: enabled === 'on' ? 'Switched on.' : 'Switched off.' }
}

export const decideSchema = z.object({ proposalId: z.uuid(), step: z.coerce.number().int().min(1).max(5), decision: z.enum(['approved', 'rejected']), note: z.string().trim().max(500).optional() })
export async function decideBankMatch(actor: Actor, body: unknown) {
  const tenant = requireRead(actor)
  const data = decideSchema.parse(body)
  return told(() => decideProposal(tenant, actor, bankMatchKind, data))
}

/** The switch, the last runs and the last 200 proposals; nothing here depends on the switch being on. */
export async function listBankMatches(actor: Actor) {
  const tenant = requireRead(actor)
  return withTenant(tenant, async (tx) => ({
    state: await agentState(tx, AGENT),
    runs: (await tx.execute(sql`
      select r.created_at as "startedAt", r.trigger_kind as trigger, u.name as "startedBy", r.status, r.outcome, r.proposals
        from ai_runs r left join users u on u.id = r.started_by where r.agent = ${AGENT} order by r.created_at desc limit 20`)).rows,
    proposals: (await tx.execute(sql`
      select p.id::text as id, q.title, q.amount_paise::text as "amountPaise", p.status, p.created_at as "createdAt"
        from ai_proposals p left join workflow_requests q on q.id = p.request_id
       where p.kind = ${bankMatchKind.kind} order by p.created_at desc limit 200`)).rows
      .map((r) => ({ ...(r as { id: string; status: string; createdAt: string; title: string | null; amountPaise: string | null }), title: r.title ?? 'Not accepted', amountPaise: Number(r.amountPaise ?? 0) })),
  }))
}

/** One proposal with the bank's own words beside each pair, read as the person looking and not by the assistant. */
export async function bankMatch(actor: Actor, id: string) {
  const tenant = requireRead(actor)
  return withTenant(tenant, async (tx) => {
    const [p] = (await tx.execute(sql`
      select p.id::text as id, p.reason, p.status, p.command, p.created_at as "createdAt", r.trigger_kind as trigger, r.code_version as "codeVersion", r.model, u.name as "startedBy"
        from ai_proposals p join ai_runs r on r.id = p.run_id left join users u on u.id = r.started_by
       where p.id = ${z.uuid().parse(id)}::uuid and p.kind = ${bankMatchKind.kind}`)).rows as { id: string; reason: string; status: string; command: unknown; createdAt: string; trigger: string; codeVersion: string; model: string | null; startedBy: string | null }[]
    if (!p) throw new FinanceError(404, 'no_such_proposal', 'no such proposal')
    // A proposal that was thrown out may hold a command that cannot be read.
    const parsed = command.safeParse(p.command)
    const lines = !parsed.success ? [] : (await tx.execute(sql`
      select l.txn_date::text as day, l.description, l.reference, (l.deposit_paise + l.withdrawal_paise)::text as amount,
             case when l.deposit_paise > 0 then 'in' else 'out' end as direction, e.posting_date::text as "postingDay", e.memo
        from (values ${sql.join(parsed.data.pairs.map((x) => sql`(${x.lineId}::uuid, ${x.glLineId}::uuid)`), sql`, `)}) as v(line_id, gl_id)
        join finance_bank_statement_lines l on l.id = v.line_id join finance_journal_lines g on g.id = v.gl_id
        join finance_journal_entries e on e.id = g.entry_id order by l.txn_date, l.id`)).rows.map((r) => ({ ...r, amountPaise: Number(r.amount) }))
    const request = await wf.liveRequest(tx, bankMatchKind.kind, p.id)
    const step = request ? (await wf.stateOf(tx, tenant, request)).step : 0
    const mayDecide = p.status === 'waiting' && request !== null && (await wf.mayDecide(tx, tenant, actor, request, step)).ok
    const { enabled } = await agentState(tx, AGENT)
    return { ...p, lines, step, mayDecide, enabled, decisions: await wf.decisionsFor(tx, bankMatchKind.kind, p.id) }
  })
}
