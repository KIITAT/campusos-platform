import { param, requiredParam, type PluginRoute } from '@campusos/module-framework'
import { exportTable, RegulatorError, type Actor, type ReturnTable } from './api'

/**
 * Each return is two routes: the tables as JSON for the page, and one table as a CSV. The router has no path
 * parameters (plan deviation 1), so a table is `?table=`.
 */
export interface ReturnSpec {
  name: string
  /** The query parameters the return reads, as typed values. */
  build: (actor: Actor, req: Request) => { run: () => Promise<ReturnTable[]>; year: number; asOn?: string }
}

export function returnRoutes(specs: ReturnSpec[]): PluginRoute[] {
  return specs.flatMap((s) => [
    {
      method: 'GET' as const,
      path: `/returns/${s.name}`,
      // A table that names people leaves only as a logged CSV; here it is a row count (NEW-1602).
      handler: async (a, req) => (await s.build(a as Actor, req).run()).map(({ subjects, ...t }) => (subjects ? { ...t, rows: [], rowCount: t.rows.length } : t)),
    },
    {
      method: 'GET' as const,
      path: `/returns/${s.name}/csv`,
      raw: true,
      handler: async (a, req) => {
        const b = s.build(a as Actor, req)
        const out = await exportTable(a as Actor, s.name, await b.run(), requiredParam(req, 'table'), b.year, b.asOn)
        return new Response(out.bytes as unknown as BodyInit, {
          headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${out.name}"`, 'cache-control': 'no-store' },
        })
      },
    },
  ])
}

export const yearParam = (req: Request, name: string): number => {
  const n = Number(requiredParam(req, name))
  if (!Number.isInteger(n) || n < 2000 || n > 2100) throw new RegulatorError(400, 'invalid', `${name} must be a year`)
  return n
}
export const optionalParam = (req: Request, name: string): string | undefined => param(req, name) || undefined
