import type { Plugin, PluginActor } from './plugin'
import type { PluginChartView, PluginPage, PluginSection } from './pages'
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

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical)
  if (record(value)) return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]))
  return value
}

/** Check a loaded plugin's chart declarations: descriptors, loaders, tool bindings and the anchor route. */
export function validateChartDatasets(plugin: Plugin): void {
  const { manifest, routes, chartLoaders } = plugin
  const defs = manifest.chartDatasets === undefined ? [] : manifest.chartDatasets
  if (!Array.isArray(defs) || (chartLoaders !== undefined && !record(chartLoaders))) bad()
  const seen = new Set<string>()
  for (const raw of defs) {
    const d = validateDescriptor(manifest.id, raw)
    if (seen.has(d.id)) bad()
    seen.add(d.id)
    if (manifest.routeRoles !== true || !d.roles.every(r => manifest.rolesWithAccess.includes(r))) bad()
    const source = routes.filter(r => r.method === 'GET' && r.path === d.anchor)
    if (source.length !== 1 || source[0]!.raw || !d.roles.every(r => source[0]!.roles?.includes(r))) bad()
    const entry = chartLoaders && Object.hasOwn(chartLoaders, d.id) ? chartLoaders[d.id] : undefined
    if (d.toolId) {
      // An explicit tool: same module, same route, same projected fields, and no loader of its own.
      const tool = (manifest.aiTools ?? []).find(t => t.id === d.toolId)
      if (entry || !tool || tool.module !== manifest.id || tool.paths.length !== 1 || tool.paths[0] !== d.anchor ||
          !d.roles.every(r => tool.roles.includes(r)) || tool.columns.length !== d.fields.length ||
          !d.fields.every((f, i) => tool.columns[i]!.key === f.key && tool.columns[i]!.unit === f.unit)) bad()
    } else {
      if (!entry || !record(entry) || typeof entry.load !== 'function' || (entry.canLoad !== undefined && typeof entry.canLoad !== 'function')) bad()
      if (d.scope === 'assigned' && !entry!.canLoad) bad()
    }
  }
  if (Object.keys(chartLoaders ?? {}).some(k => !seen.has(k))) bad()
}

/** The second argument comes from the verified installation record, or null for an unverified install. */
export function registerChartDatasets(plugin: Plugin, verified: ModuleManifest | null): readonly ChartDataset[] {
  if (!verified) return []
  validateChartDatasets(plugin)
  const loaded = plugin.manifest
  if (verified.id !== loaded.id || verified.version !== loaded.version || verified.routeRoles !== loaded.routeRoles ||
      JSON.stringify(canonical(verified.chartDatasets ?? [])) !== JSON.stringify(canonical(loaded.chartDatasets ?? []))) bad()
  return loaded.chartDatasets ?? []
}

// --- helpers the module loaders share -------------------------------------

/** A database integer (bigint arrives as a string) as a safe JS number; anything else refuses the read. */
export function safeInt(v: unknown): number {
  const n = typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : v
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new Error('chart value out of range')
  return n
}

const dayMs = (iso: string) => Date.parse(`${iso}T00:00:00Z`)
const isoOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Every calendar day from `from` to `to` inclusive, as ISO dates (IST dates are plain dates). */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = []
  for (let t = dayMs(from); t <= dayMs(to); t += 86_400_000) out.push(isoOf(t))
  return out
}

/** Every `YYYY-MM` the range touches. */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = []
  let [y, m] = from.slice(0, 7).split('-').map(Number) as [number, number]
  const end = to.slice(0, 7)
  for (;;) {
    const key = `${y}-${String(m).padStart(2, '0')}`
    out.push(key)
    if (key >= end) return out
    if (++m > 12) { m = 1; y++ }
  }
}

/** The IST window of a date range as two instants: midnight of `from` to midnight after `to`. */
export function istWindow(from: string, to: string): { start: string; end: string } {
  return { start: `${from}T00:00:00+05:30`, end: `${isoOf(dayMs(to) + 86_400_000)}T00:00:00+05:30` }
}

/** The required date range, or a refusal: loaders never read an open window. */
export function requireRange(filters: ResolvedFilters): FixedRange {
  if (!filters.dateRange) throw new Error('chart needs a date range')
  return filters.dateRange
}

// --- landing and view helpers (kept out of the root entry so no archive's host banner changes) ---

/** The data key a landing chart slug reads from. */
export const chartDataKey = (slug: string): string => `p227_${slug.replace(/-/g, '_')}`

/**
 * Run a page's optional chart supplement (P2-27a): nothing when none is declared or none is wanted,
 * only the requested keys back, and a failed or slow read gives `{}` so the page itself survives.
 */
export async function runChartBlocks(
  page: PluginPage,
  actor: PluginActor,
  req: Request,
  blockIds?: readonly string[],
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  return (await runChartBlocksWithOutcome(page, actor, req, blockIds, timeoutMs)).data
}

export async function runChartBlocksWithOutcome(
  page: PluginPage,
  actor: PluginActor,
  req: Request,
  blockIds?: readonly string[],
  timeoutMs = 3000,
): Promise<{ data: Record<string, unknown>; failure: 'refused' | 'timeout' | 'failed' | null }> {
  if (!page.loadChartBlocks || blockIds?.length === 0) return { data: {}, failure: null }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const data = await Promise.race([
      page.loadChartBlocks(actor, req, blockIds),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) }),
    ])
    if (data === null) return { data: {}, failure: 'timeout' }
    const wanted = blockIds ? new Set(blockIds.map(chartDataKey)) : null
    return { data: Object.fromEntries(Object.entries(data).filter(([k]) => k.startsWith('p227_') && (!wanted || wanted.has(k)))), failure: null }
  } catch (error) {
    const status = (error as { status?: unknown } | null | undefined)?.status
    return { data: {}, failure: status === 403 ? 'refused' : 'failed' }
  } finally {
    clearTimeout(timer)
  }
}

export const isChartView = (s: PluginSection): s is PluginChartView => s.kind === 'chart-view'
