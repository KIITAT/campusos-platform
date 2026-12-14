import { resolve } from 'node:path'
import { withAssistantRead } from '../../packages/db/src/assistant'
import { authDb, corePool } from '../../packages/db/src/index'
import { validateLoadEnvironment } from './seed'

/**
 * The 1.5 s gate for chart datasets at load scale (P2-27 b1.33, decision 1717): 20 sequential runs per dataset at
 * its full supported range as the most privileged tenant staff, p95 (the 19th observation) at most 1,500 ms and
 * no run that is not ok. `evaluateDatasets` is the pure gate; `main` measures the real loaders.
 */
export const P95_LIMIT_MS = 1500
export const RUNS = 20
export type Run = { ms: number; status: string }

export const p95 = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1]!

export function evaluateDatasets(declared: string[], measured: Record<string, Run[]>): { failures: string[]; p95: Record<string, number> } {
  const failures: string[] = []
  const out: Record<string, number> = {}
  for (const id of declared) {
    const r = measured[id]
    if (!r) { failures.push(`${id}: not measured`); continue }
    if (r.length !== RUNS) { failures.push(`${id}: ${r.length} runs, need ${RUNS}`); continue }
    const bad = r.filter((x) => x.status !== 'ok').length
    if (bad) { failures.push(`${id}: ${bad} run(s) not ok`); continue }
    out[id] = Math.round(p95(r.map((x) => x.ms)))
    if (out[id]! > P95_LIMIT_MS) failures.push(`${id}: p95 ${out[id]} ms over ${P95_LIMIT_MS}`)
  }
  return { failures, p95: out }
}

const IST = 330 * 60_000
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10)

async function main() {
  try {
    validateLoadEnvironment(process.env)
    const slug = process.env.CHART_LOAD_TENANT ?? 'load-00'
    const adm = await authDb.$client.query(`select u.id, u.email, u.institution_id from users u join institutions i on i.id = u.institution_id where i.slug = $1 and u.role = 'institution_admin'`, [slug])
    if (!adm.rows.length) throw new Error(`${slug} is not seeded`)
    const admin = { id: adm.rows[0].id, email: adm.rows[0].email, institutionId: adm.rows[0].institution_id, role: 'institution_admin' as const }
    // The fees datasets read a tenant of their own (`load-fees`, see fees-chart-fixture.ts) when it exists.
    const feesAdm = await authDb.$client.query("select u.id, u.email, u.institution_id from users u join institutions i on i.id = u.institution_id where i.slug = 'load-fees' and u.role = 'institution_admin'")
    const feesAdmin = feesAdm.rows.length ? { id: feesAdm.rows[0].id, email: feesAdm.rows[0].email, institutionId: feesAdm.rows[0].institution_id, role: 'institution_admin' as const } : null
    const mods = ['finance', 'fees', 'attendance', 'hostel', 'library', 'hr', 'admissions', 'examinations']
    // The seed's journal ends on 31 Mar 2026: measure at the end of the populated window (CHART_LOAD_NOW overrides).
    const now = new Date(process.env.CHART_LOAD_NOW ?? Date.now())
    const today = iso(now.getTime() + IST)
    const declared: string[] = []
    const measured: Record<string, Run[]> = {}
    const skipped: Record<string, string> = {}
    for (const m of mods) {
      const { plugin } = (await import(`../../packages/modules/${m}/plugin.ts`)) as { plugin: import('@campusos/module-framework').Plugin }
      for (const d of plugin.manifest.chartDatasets ?? []) {
        declared.push(d.id)
        const who = m === 'fees' && feesAdmin ? feesAdmin : admin
        const terms = (await authDb.$client.query('select code from academic_terms where institution_id = $1 order by (ends_on - starts_on) desc limit 1', [who.institutionId]).catch(() => ({ rows: [] }))).rows
        const loader = plugin.chartLoaders?.[d.id]
        const days = d.maxRangeDays ?? 366
        const filters = {
          ...(d.filters.includes('dateRange') ? { dateRange: { from: iso(Date.parse(`${today}T00:00:00Z`) - (days - 1) * 86_400_000), to: today } } : {}),
          ...(d.filters.includes('termCode') ? { termCode: terms[0]?.code } : {}),
          ...(d.filters.includes('year') ? { year: Number(today.slice(0, 4)) } : {}),
        }
        if (d.filters.includes('termCode') && !terms[0]) { skipped[d.id] = 'no term in the load tenant'; continue }
        if (!loader) {
          const route = plugin.routes.find((r) => r.method === 'GET' && r.path === d.anchor)!
          const call = () => withAssistantRead(who.institutionId, async () => route.handler(who as never, new Request(`http://load.local/x?year=${(filters as { year?: number }).year ?? today.slice(0, 4)}`)))
          measured[d.id] = await time(call)
          continue
        }
        measured[d.id] = await time(() => withAssistantRead(who.institutionId, () => loader.load(who as never, filters as never, now), { statementTimeoutMs: 3000 }))
      }
    }
    const { failures, p95: result } = evaluateDatasets(declared.filter((id) => !skipped[id]), measured)
    process.stdout.write(`${JSON.stringify({ tenant: slug, p95: result, skipped, failures })}\n`)
    if (failures.length) process.exitCode = 1
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exitCode = 1
  } finally {
    await Promise.all([corePool.end(), authDb.$client.end()])
  }
}

export async function time(call: () => Promise<unknown>): Promise<Run[]> {
  await call().catch(() => undefined) // one unmeasured warm-up
  const out: Run[] = []
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now()
    let status = 'ok'
    try { await call() } catch (e) { status = /statement timeout|canceling/i.test(String(e)) ? 'timeout' : 'error' }
    out.push({ ms: performance.now() - start, status })
  }
  return out
}

if (process.argv[1] && resolve(process.argv[1]) === resolve('scripts/load/chart-datasets.ts')) void main()
