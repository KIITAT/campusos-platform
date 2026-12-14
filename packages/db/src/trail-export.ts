import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { authDb } from './client'
import { BATCH, genesis, platformBatch, readsBatch, rowHash, tenantBatch, type ChainRow, type Exec } from './audit-chain'

/**
 * The daily trail export (P1-15f.1, NEW-464): every tenant, platform and sensitive-read entry after `since`, from one
 * REPEATABLE READ READ ONLY snapshot, each chain verified from its first link to the head captured in that
 * snapshot. A chain with an altered, missing, unsealed or mis-linked row refuses the whole export.
 */

export interface TrailExportManifest {
  schema: 'campusos-trail-export/1'
  since: string
  asOf: string
  chains: { scope: string; from: number; to: number; head: string }[]
  /** Hex sha256 over exactly the bytes handed to the sink, in order. */
  sha256: string
}

const refused = (scope: string, why: string) => new Error(`trail export refused: ${scope} ${why}`)
const hex = (v: unknown) => (Buffer.isBuffer(v) ? v.toString('hex') : v)
const plain = (row: object) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, hex(v)]))

export async function appendTrailExport(since: Date, sink: (line: string) => Promise<void>): Promise<TrailExportManifest> {
  if (Number.isNaN(since.getTime())) throw new Error('trail export refused: since is not a date')
  const digest = createHash('sha256')
  const emit = async (value: object) => {
    const line = JSON.stringify(value) + '\n'
    digest.update(line, 'utf8')
    await sink(line)
  }
  return authDb.transaction(async (tx) => {
    const ex = tx as unknown as Exec
    const asOf = (await ex.execute<{ t: string }>(sql`select to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as t`)).rows[0]!.t
    const ids = (await ex.execute<{ id: string }>(sql`select distinct institution_id::text as id from audit_chain`)).rows.map((r) => r.id)
    const readIds = (await ex.execute<{ id: string }>(sql`select distinct institution_id::text as id from sensitive_reads`)).rows.map((r) => r.id)
    const platform = (await ex.execute<{ n: string }>(sql`select count(*)::text as n from platform_audit_log`)).rows[0]!.n !== '0'
    const loose = await ex.execute(sql`select 1 from audit_log a where not exists (select 1 from audit_chain c where c.audit_id = a.id) limit 1`)
    if (loose.rows.length) throw refused('tenant', 'holds an audit row that was never sealed')

    const chains = [
      ...ids.map((id) => ({ scope: `tenant:${id}`, chain: id, kind: 'audit', next: (after: number) => tenantBatch(id, after, ex) })),
      ...readIds.map((id) => ({ scope: `reads:${id}`, chain: `reads:${id}`, kind: 'read', next: (after: number) => readsBatch(id, after, ex) })),
      ...(platform ? [{ scope: 'platform', chain: 'platform', kind: 'platform', next: (after: number) => platformBatch(after, ex) }] : []),
    ].sort((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0))

    const manifest: TrailExportManifest['chains'] = []
    for (const c of chains) {
      let expected = 1
      let prev: Buffer = genesis(c.chain)
      let first: number | null = null
      let last = 0
      let head = ''
      for (let after = 0; ; ) {
        const rows = (await c.next(after)).rows as ChainRow[]
        for (const r of rows) {
          const seq = Number(r.seq)
          if (seq !== expected) throw refused(c.scope, `is missing seq ${expected}`)
          if (!r.prev_hash.equals(prev)) throw refused(c.scope, `does not link at seq ${seq}`)
          if (r.id === null) throw refused(c.scope, `lost the audit row at seq ${seq}`)
          if (!rowHash(r.prev_hash, c.chain, r).equals(r.hash)) throw refused(c.scope, `changed the row at seq ${seq}`)
          if (r.at_text && Date.parse(r.at_text) >= since.getTime()) {
            first ??= seq
            await emit({ kind: c.kind, scope: c.scope, ...plain(r) })
          }
          prev = r.hash; expected = seq + 1; last = seq; head = r.hash.toString('hex'); after = seq
        }
        if (rows.length < BATCH) break
      }
      manifest.push({ scope: c.scope, from: first ?? last + 1, to: last, head })
    }
    return { schema: 'campusos-trail-export/1', since: since.toISOString(), asOf, chains: manifest, sha256: digest.digest('hex') }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}
