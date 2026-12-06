import { resolve } from 'node:path'
import type { PluginPage } from '@campusos/module-framework'
import { authDb, corePool } from '../../packages/db/src/index'
import { evaluateDatasets, time, type Run } from './chart-datasets'
import { validateLoadEnvironment } from './seed'

/**
 * The 1.5 s gate for the module-landing charts at load scale (P2-27a step 10, decision 1717): 20 sequential runs
 * of each landing's guarded read as the tenant administrator, p95 (the 19th observation) at most 1,500 ms and no
 * run that is not ok. The finance work-queues candidate was measured as the whole landing `load` (the chart adds no
 * query): 16 s p95 at 10M journal lines, so it was dropped and is not listed (P2-27a section 12). `evaluateLanding` is the pure gate; `main` measures the real pages.
 */
export const LANDINGS = [
  { id: 'fees:posted-by-term', module: 'fees', slug: 'posted-by-term' },
  { id: 'attendance:sessions-by-day', module: 'attendance', slug: 'sessions-by-day' },
  { id: 'hostel:beds-by-block', module: 'hostel', slug: 'beds-by-block' },
  { id: 'library:circulation-by-week', module: 'library', slug: 'circulation-by-week' },
  { id: 'hr:staff-by-employment', module: 'hr', slug: 'staff-by-employment' },
  { id: 'admissions:applications-by-status', module: 'admissions', slug: 'applications-by-status' },
  { id: 'examinations:exams-by-kind', module: 'examinations', slug: 'exams-by-kind' },
] as const

export const evaluateLanding = (measured: Record<string, Run[]>, ids: string[] = LANDINGS.map((l) => l.id)) => evaluateDatasets(ids, measured)

/** A pass must read real rows (section 7): a missing key, an empty list or all-zero measures is a failed run. */
export function assertDrawn(d: Record<string, unknown>): void {
  const rows = Object.values(d)[0]
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('empty')
  const measured = rows.some((r) => Object.values(r as Record<string, unknown>).some((v) => typeof v === 'number' && v > 0))
  if (!measured) throw new Error('all zero')
}

async function adminOf(slug: string) {
  const r = await authDb.$client.query(`select u.id, u.email, u.institution_id from users u join institutions i on i.id = u.institution_id where i.slug = $1 and u.role = 'institution_admin' limit 1`, [slug])
  return r.rows.length ? { id: r.rows[0].id as string, email: r.rows[0].email as string, institutionId: r.rows[0].institution_id as string, role: 'institution_admin' as const } : null
}

async function main() {
  try {
    validateLoadEnvironment(process.env)
    const slug = process.env.CHART_LOAD_TENANT ?? 'load-00'
    const admin = await adminOf(slug)
    if (!admin) throw new Error(`${slug} is not seeded`)
    const feesAdmin = (await adminOf('load-fees')) ?? admin
    const req = new Request('http://load.local/')
    const measured: Record<string, Run[]> = {}
    // LANDING_ONLY=a,b measures only those modules (the journal and the 30,000-student tenant live in a different copy).
    const only = process.env.LANDING_ONLY?.split(',')
    const chosen = LANDINGS.filter((l) => !only || only.includes(l.module))
    for (const l of chosen) {
      const { pages } = (await import(`../../packages/modules/${l.module}/pages.ts`)) as { pages: PluginPage[] }
      const page = pages.find((p) => p.path === '/' && p.menu)!
      const who = l.module === 'fees' ? feesAdmin : admin
      measured[l.id] = await time(() => page.loadChartBlocks!(who as never, req, [l.slug]).then((d) => assertDrawn(d)))
    }
    const { failures, p95 } = evaluateLanding(measured, chosen.map((l) => l.id))
    process.stdout.write(`${JSON.stringify({ tenant: slug, p95, failures })}\n`)
    if (failures.length) process.exitCode = 1
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exitCode = 1
  } finally {
    await Promise.all([corePool.end(), authDb.$client.end()])
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve('scripts/load/landing-charts.ts')) void main()
