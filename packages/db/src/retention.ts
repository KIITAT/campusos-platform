import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { audit, platformAudit } from './audit'
import { chainHeads, readsBatch, tenantBatch } from './audit-chain'
import { authDb } from './client'
import { institutions } from './schema'

/**
 * Retention purges, the offboarding export (AUD-08, NEW-09; P1-08d).
 *
 * The purge runs as the database owner, from the `audit purge` ops command:
 * the worker runs as the application role, which cannot touch `sessions` or
 * `"verificationToken"`. Core's rules are in `campusos_purge_expired` and
 * `campusos_purge_platform` (core 0016); each module adds
 * `dpdp_retention.purge_<module>(inst uuid)` in its own migration.
 *
 * Not exported from the package index, so plugin archives are unchanged.
 */

/** The schedule, in words. The SQL is the rule; this is its label (`audit purge --dry-run` prints it). */
export const RETENTION_SCHEDULE: readonly { table: string; module: string; rule: string }[] = [
  { table: 'sessions', module: 'core', rule: 'expired more than a day ago' },
  { table: 'verificationToken', module: 'core', rule: 'expired more than a day ago' },
  { table: 'background_jobs', module: 'core', rule: 'finished more than 90 days ago' },
  { table: 'assistant_events', module: 'core', rule: 'older than 30 days' },
  { table: 'notifications', module: 'notices', rule: 'older than 365 days' },
  { table: 'admissions_enquiries', module: 'admissions', rule: 'no accepted application and no activity for 365 days; anonymised' },
  { table: 'hr_job_applicants', module: 'hr', rule: 'not hired, opening closed more than 365 days ago; anonymised' },
  { table: 'attendance_devices', module: 'attendance', rule: 'the person was erased' },
  { table: 'library_sessions', module: 'library', rule: 'closed more than the presence retention days ago (default 90); events likewise' },
  { table: 'chat_messages', module: 'chat', rule: 'older than the institution\'s chat retention days (default 365); a parent or student conversation never under 365' },
  { table: 'meetings', module: 'meetings', rule: 'the meeting link is removed 24 hours after the end (at once when cancelled)' },
  { table: 'meetings', module: 'meetings', rule: 'ended more than 400 days ago' },
  { table: 'meetings_opens', module: 'meetings', rule: 'last opened more than 90 days ago' },
  { table: 'hostel_presence_log', module: 'hostel', rule: 'older than the presence retention days (default 90); resolved cases and decided passes likewise' },
  { table: 'learn_ticks', module: 'learning', rule: 'the lesson day is more than 400 days ago' },
  { table: 'learn_reads', module: 'learning', rule: 'read more than 400 days ago' },
  { table: 'learn_files', module: 'learning', rule: 'removed, or a teacher\'s file added more than 400 days ago; the bytes go, the line stays' },
  { table: 'learn_items', module: 'learning', rule: 'removed, itself or with its unit, more than 400 days ago: title, text and link are blanked, the line stays; the audit log keeps what it recorded' },
  { table: 'learn_submissions', module: 'learning', rule: 'the lesson day is more than 400 days ago' },
  { table: 'learn_extensions', module: 'learning', rule: 'the lesson day is more than 400 days ago' },
  { table: 'learn_enrolments', module: 'learning', rule: 'cancelled without being finished more than 400 days ago, in a closed training, or of an erased login whose staff record is missing or has ended' },
]

export interface PurgeReport {
  /** The `dpdp.retention_run` entity id on the platform chain, so the log line and the chain match. */
  runId: string
  dryRun: boolean
  institutions: { id: string; slug: string; purged: Record<string, number> }[]
  platform: Record<string, number>
}

class DryRun extends Error {}

const total = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0)

/** Runs `work` in a transaction; on a dry run the transaction is rolled back after `work` returns. */
async function inTransaction<T>(dryRun: boolean, work: (tx: Parameters<Parameters<typeof authDb.transaction>[0]>[0]) => Promise<T>): Promise<T> {
  let out!: T
  try {
    await authDb.transaction(async (tx) => {
      out = await work(tx)
      if (dryRun) throw new DryRun()
    })
  } catch (e) {
    if (!(e instanceof DryRun)) throw e
  }
  return out
}

export async function purgeExpired(opts: { dryRun?: boolean; institutionId?: string } = {}): Promise<PurgeReport> {
  const dryRun = opts.dryRun ?? false
  const all = await authDb
    .select({ id: institutions.id, slug: institutions.slug })
    .from(institutions)
    .where(opts.institutionId ? eq(institutions.id, opts.institutionId) : undefined)
    .orderBy(institutions.id)
  const report: PurgeReport = { runId: randomUUID(), dryRun, institutions: [], platform: {} }
  for (const inst of all) {
    const purged = await inTransaction(dryRun, async (tx) => {
      const r = await tx.execute<{ purged: Record<string, number> }>(sql`select public.campusos_purge_expired(${inst.id}) as purged`)
      const counts = r.rows[0]!.purged
      if (total(counts) > 0) {
        await audit(tx, {
          institutionId: inst.id, actorId: null, actorEmail: 'retention purge', moduleId: 'core',
          action: 'dpdp.retention_purged', entity: 'institutions', entityId: inst.id,
          reason: 'the retention schedule', detail: { purged: counts },
        })
      }
      return counts
    })
    report.institutions.push({ id: inst.id, slug: inst.slug, purged })
  }
  const touched = report.institutions.filter((i) => total(i.purged) > 0).length
  report.platform = await inTransaction(dryRun, async (tx) => {
    const r = await tx.execute<{ purged: Record<string, number> }>(sql`select public.campusos_purge_platform() as purged`)
    const counts = r.rows[0]!.purged
    await platformAudit(tx, {
      actorId: null, actorEmail: 'retention purge', moduleId: 'core', action: 'dpdp.retention_run',
      entity: 'institutions', entityId: report.runId, reason: 'the retention schedule',
      detail: { institutions: touched, platform: counts },
    })
    return counts
  })
  return report
}

export { appendTrailExport, type TrailExportManifest } from './trail-export'

const BATCH = 5000
const hex = (v: unknown) => (Buffer.isBuffer(v) ? v.toString('hex') : v)
const plain = (row: object) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, hex(v)]))

/**
 * Everything the verifier hashes for one institution, one object per line: a
 * header (with the chain heads), every audit link with its row, then every
 * sensitive-read row, in seq order. Salts and hashes are lowercase hex, so
 * `rowHash` can be recomputed offline.
 */
export async function* trailExport(institutionId: string): AsyncGenerator<Record<string, unknown>> {
  const [inst] = await authDb
    .select({ id: institutions.id, slug: institutions.slug, name: institutions.name })
    .from(institutions)
    .where(eq(institutions.id, institutionId))
  if (!inst) throw new Error(`no institution ${institutionId}`)
  yield { kind: 'header', format: 'campusos-trail-export/1', institution: inst, exportedAt: new Date().toISOString(), heads: await chainHeads({ institutionId }) }
  for (const [kind, batch] of [['audit', tenantBatch], ['read', readsBatch]] as const) {
    let after = 0
    for (;;) {
      const rows = (await batch(institutionId, after)).rows
      for (const row of rows) yield { kind, ...plain(row) }
      if (rows.length < BATCH) break
      after = Number(rows[rows.length - 1]!.seq)
    }
  }
  yield* assistantEvents(institutionId)
}

/**
 * The assistant's events (P2-25a1), after the trail: safe columns and the actor
 * only, never a commitment. Not chained, so no sequence number goes in the
 * header and recordOffboarding's check does not cover them; the caller stops
 * new turns first (plan 4).
 */
async function* assistantEvents(institutionId: string): AsyncGenerator<Record<string, unknown>> {
  let after: { turn: string; ordinal: number } | null = null
  for (;;) {
    const rows: Record<string, unknown>[] = (await authDb.execute<Record<string, unknown>>(sql`
      select actor_id, turn_id, ordinal, occurred_at, kind, status, tool, source, row_count
        from assistant_events where institution_id = ${institutionId}
         ${after ? sql`and (turn_id, ordinal) > (${after.turn}::uuid, ${after.ordinal})` : sql``}
       order by turn_id, ordinal limit ${BATCH}`)).rows
    for (const row of rows) yield { ...row, kind: 'assistant_event', event_kind: row.kind }
    if (rows.length < BATCH) return
    const last = rows[rows.length - 1]!
    after = { turn: String(last.turn_id), ordinal: Number(last.ordinal) }
  }
}

/**
 * Notes the export on the platform trail and, with `delete`, removes the
 * institution (the cascade follows). `auditSeq` and `readSeq` are the last
 * audit link and sensitive read the file holds (0 for none): the delete is
 * refused when either chain moved after the export, since the cascade would
 * take rows the file does not have (review of P1-08d).
 */
export async function recordOffboarding(
  institutionId: string,
  file: { name: string; sha256: string; lines: number; auditSeq: number; readSeq: number },
  opts: { delete: boolean },
): Promise<void> {
  await authDb.transaction(async (tx) => {
    if (opts.delete) {
      // FOR UPDATE conflicts with the key-share lock every new chain row takes
      // on its institution, so nothing is appended between this check and the delete.
      await tx.execute(sql`select id from institutions where id = ${institutionId} for update`)
      const heads = await tx.execute<{ audit: string; reads: string }>(sql`
        select (select coalesce(max(seq), 0) from audit_chain where institution_id = ${institutionId})::text as audit,
               (select coalesce(max(seq), 0) from sensitive_reads where institution_id = ${institutionId})::text as reads`)
      const h = heads.rows[0]!
      if (Number(h.audit) !== file.auditSeq || Number(h.reads) !== file.readSeq) {
        throw new Error('the trail changed after the export; run offboard again')
      }
    }
    await platformAudit(tx, {
      institutionId, actorId: null, actorEmail: 'offboarding', moduleId: 'core',
      action: 'institution.trail_exported', entity: 'institutions', entityId: institutionId,
      reason: 'the trail was exported before offboarding', detail: { file: file.name, sha256: file.sha256, lines: file.lines },
    })
    if (opts.delete) await tx.delete(institutions).where(eq(institutions.id, institutionId))
  })
}
