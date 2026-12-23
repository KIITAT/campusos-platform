import { param, type PluginPage } from '@campusos/module-framework'
import type { Actor, ReturnTable } from './api'
import { RegulatorError } from './api/errors'
import { yearParam } from './returns-routes'

const ADMIN = ['institution_admin', 'super_admin'] as const

/**
 * A return's page: year choices, then one link per table to its CSV (decision 2181). The tables have different
 * columns, so the page lists them with their size and the officer opens the CSV.
 */
export function returnPage(spec: {
  path: string
  title: string
  menu: string
  name: string
  yearParam: string
  note: string
  /** The default year when none is chosen. */
  defaultYear: () => number
  build: (actor: Actor, year: number, req: Request) => Promise<ReturnTable[]>
  extraParams?: string[]
}): PluginPage {
  return {
    path: spec.path,
    title: spec.title,
    menu: spec.menu,
    roles: [...ADMIN],
    async load(actor, req) {
      const year = param(req, spec.yearParam) ? yearParam(req, spec.yearParam) : spec.defaultYear()
      // A setting not entered yet is said on the page, not thrown at the host (V-2).
      const tables = await spec.build(actor as Actor, year, req).catch((e) => {
        if (e instanceof RegulatorError && e.code === 'regulator_settings_missing') return e.message
        throw e
      })
      const missing = typeof tables === 'string' ? tables : null
      const extra = (spec.extraParams ?? []).map((k) => (param(req, k) ? `&${k}=${param(req, k)}` : '')).join('')
      const base = `/api/v1/modules/regulator/returns/${spec.name}/csv?${spec.yearParam}=${year}${extra}`
      const d = spec.defaultYear()
      return {
        year: String(year),
        yearLinks: [d - 1, d, d + 1].map((y) => ({ label: String(y), href: `/m/regulator${spec.path}?${spec.yearParam}=${y}`, active: y === year })),
        missing,
        tables: (typeof tables === 'string' ? [] : tables).map((t) => ({ title: t.title, ref: t.dcfRef, rows: String(t.rows.length), csv: 'Download CSV', href: `${base}&table=${t.id}`, id: t.id })),
      }
    },
    sections: (data) => [
      { kind: 'note', tone: 'info', text: spec.note },
      ...(data.missing
        ? [
            { kind: 'note' as const, tone: 'warn' as const, text: String(data.missing) },
            { kind: 'links' as const, links: [{ label: 'Open the Returns settings', href: '/m/regulator' }] },
          ]
        : []),
      { kind: 'links', title: 'Year', links: data.yearLinks as never },
      {
        kind: 'table',
        title: `Tables for ${String(data.year)}`,
        rows: 'tables',
        empty: 'Nothing to show.',
        columns: [{ key: 'title', label: 'Table' }, { key: 'ref', label: 'Form block' }, { key: 'rows', label: 'Rows' }, { key: 'csv', label: '', href: '{href}' }],
      },
    ],
  }
}
