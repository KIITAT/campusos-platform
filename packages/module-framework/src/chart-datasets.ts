import type { Plugin, PluginActor } from './plugin'
import type { ModuleManifest, Role } from './types'

/**
 * Chart datasets (P2-27 b1). A module declares, in its signed manifest, the aggregate
 * sources the Charts module may draw: typed fields, exact bounded filters and the shapes
 * they support. The rows come from a loader the module binds in `plugin.chartLoaders`
 * (or from a registered assistant tool named by `toolId`). There is no free query.
 */
export type Cell = string | number | boolean | null
export type ChartUnit = 'text' | 'date' | 'month' | 'boolean' | 'count' | 'paise' | 'percent'
export type ChartField = Readonly<{
  key: string; label: string; unit: ChartUnit; kind: 'dimension' | 'measure'
  additive?: true; nonNegative?: true
}>
export type ChartFilter = 'dateRange' | 'termCode' | 'year' | 'month'
export type RelativeRange = 'last-7-days' | 'last-30-days' | 'last-90-days' | 'this-month' | 'this-fy'
export type FixedRange = Readonly<{ from: string; to: string }>
export type FilterValues = Readonly<Partial<{ dateRange: FixedRange | { relative: RelativeRange }; termCode: string; year: number; month: number }>>
export type ResolvedFilters = Readonly<Partial<{ dateRange: FixedRange; termCode: string; year: number; month: number }>>
export type ChartDataset = Readonly<{
  id: string; version: 1; label: string; roles: readonly Role[]
  scope: 'institution' | 'assigned'; shareable: boolean
  fields: readonly ChartField[]; filters: readonly ChartFilter[]; required: readonly ChartFilter[]
  rowCap: number; maxRangeDays?: 90 | 366; anchor: string; ordered?: string; pairs?: readonly (readonly [string, string])[]
  edges?: readonly [string, string, string]; hierarchy?: readonly [string, string]; stages?: string
  toolId?: 'finance_period' | 'library_count'
}>
export type ChartRows = Readonly<{ rows: readonly (readonly Cell[])[]; complete: boolean }>
export type ChartLoader = (actor: PluginActor, filters: ResolvedFilters, now: Date) => Promise<ChartRows>
export type ChartLoaderEntry = Readonly<{ load: ChartLoader; canLoad?: (actor: PluginActor) => Promise<boolean> }>

/** The roles that may build or read a chart (decision 1703). */
export const CHART_ROLES: readonly Role[] = ['institution_admin', 'super_admin', 'accounts_staff', 'hod', 'faculty', 'library_staff', 'hostel_staff']
/** Modules whose rows are personal or sensitive: never a chart source (decision 1702). */
export const CHART_SENSITIVE_MODULES: readonly string[] = ['care', 'counselling', 'health', 'consent', 'mentoring', 'parents']

const KEY = /^[a-z][a-zA-Z0-9]{0,39}$/
const UNITS = ['text', 'date', 'month', 'boolean', 'count', 'paise', 'percent']
const FILTERS = ['dateRange', 'termCode', 'year', 'month']
const TOOLS = ['finance_period', 'library_count']

const bad = (): never => { throw new Error('invalid chartDatasets declaration') }
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))
const only = (v: object, allowed: string) => Object.keys(v).every(k => allowed.split(' ').includes(k))
const fieldKey = (s: unknown): s is string => typeof s === 'string' && KEY.test(s) && !Object.hasOwn(Object.prototype, s)

/** Check one descriptor on its own: shape, bounds and the capabilities it claims. */
function validateDescriptor(moduleId: string, d: unknown): ChartDataset {
  if (!record(d) || !only(d, 'id version label roles scope shareable fields filters required rowCap maxRangeDays anchor ordered pairs edges hierarchy stages toolId')) return bad()
  const x = d as unknown as ChartDataset & Record<string, unknown>
  if (typeof x.id !== 'string' || !new RegExp(`^${moduleId}:[a-z][a-z0-9-]{0,39}$`).test(x.id) || x.version !== 1) bad()
  if (CHART_SENSITIVE_MODULES.includes(moduleId)) bad()
  if (typeof x.label !== 'string' || !x.label.trim() || x.label.length > 80) bad()
  if (!Array.isArray(x.roles) || !x.roles.length || new Set(x.roles).size !== x.roles.length || !x.roles.every(r => CHART_ROLES.includes(r))) bad()
  if (x.scope !== 'institution' && x.scope !== 'assigned') bad()
  if (typeof x.shareable !== 'boolean' || (x.shareable && x.scope === 'assigned')) bad()
  if (!Array.isArray(x.fields) || x.fields.length < 1 || x.fields.length > 12) bad()
  const byKey = new Map<string, ChartField>()
  for (const f of x.fields) {
    if (!record(f) || !only(f, 'key label unit kind additive nonNegative') || !fieldKey(f.key) || byKey.has(f.key as string) ||
        typeof f.label !== 'string' || !f.label.trim() || f.label.length > 48 || !UNITS.includes(f.unit as string) ||
        (f.kind !== 'dimension' && f.kind !== 'measure') ||
        ((f.additive !== undefined && f.additive !== true) || (f.nonNegative !== undefined && f.nonNegative !== true)) ||
        (f.kind === 'dimension' && (f.additive || f.nonNegative))) bad()
    byKey.set(f.key as string, f as ChartField)
  }
  const dim = (k: unknown) => typeof k === 'string' && byKey.get(k)?.kind === 'dimension'
  const nonNegMeasure = (k: unknown) => typeof k === 'string' && byKey.get(k)?.kind === 'measure' && byKey.get(k)?.nonNegative === true
  if (!Array.isArray(x.filters) || new Set(x.filters).size !== x.filters.length || !x.filters.every(f => FILTERS.includes(f))) bad()
  if (!Array.isArray(x.required) || new Set(x.required).size !== x.required.length || !x.required.every(f => x.filters.includes(f))) bad()
  if (!Number.isInteger(x.rowCap) || x.rowCap < 1 || x.rowCap > 366) bad()
  if (x.maxRangeDays !== undefined && ((x.maxRangeDays !== 90 && x.maxRangeDays !== 366) || !x.filters.includes('dateRange'))) bad()
  if (typeof x.anchor !== 'string' || !/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(x.anchor)) bad()
  if (x.ordered !== undefined && !dim(x.ordered)) bad()
  if (x.pairs !== undefined) {
    if (!Array.isArray(x.pairs) || !x.pairs.length) bad()
    for (const p of x.pairs) {
      if (!Array.isArray(p) || p.length !== 2 || p[0] === p[1] || !nonNegMeasure(p[0]) || !nonNegMeasure(p[1]) || byKey.get(p[0])!.unit !== byKey.get(p[1])!.unit) bad()
    }
  }
  if (x.edges !== undefined) {
    const e = x.edges
    if (!Array.isArray(e) || e.length !== 3 || e[0] === e[1] || !dim(e[0]) || !dim(e[1]) || !nonNegMeasure(e[2]) || !byKey.get(e[2])!.additive) bad()
  }
  if (x.hierarchy !== undefined) {
    const h = x.hierarchy
    if (!Array.isArray(h) || h.length !== 2 || h[0] === h[1] || !dim(h[0]) || !dim(h[1])) bad()
  }
  if (x.stages !== undefined && !dim(x.stages)) bad()
  if (x.toolId !== undefined && !TOOLS.includes(x.toolId)) bad()
  return x
}

/** Check a loaded plugin's chart declarations (descriptors here; loaders and routes in b1.02). */
export function validateChartDatasets(plugin: Plugin): void {
  const defs = plugin.manifest.chartDatasets === undefined ? [] : plugin.manifest.chartDatasets
  if (!Array.isArray(defs)) bad()
  const seen = new Set<string>()
  for (const d of defs) {
    const ok = validateDescriptor(plugin.manifest.id, d)
    if (seen.has(ok.id)) bad()
    seen.add(ok.id)
  }
}


