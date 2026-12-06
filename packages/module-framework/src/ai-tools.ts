import type { Plugin } from './plugin'
import { ROLES } from './roles'
import type { ModuleManifest, Role } from './types'

export type Cell = string | number | boolean | null
export type Column = { key: string; label: string; unit: 'text' | 'count' | 'paise' | 'percent' | 'date' | 'boolean' }
export type Chart = { type: 'bar' | 'line'; x: string; y: string }
export type Args = Record<string, string | number>
export type Operation = 'rows' | 'sum' | 'count' | 'equal'
export type Ref = {
  id: string; module: string; version: string; tool: string; route: string
  scope: 'institution' | 'assigned' | 'self'; filters: Args; asOf: string
}
export type ReportSpec = {
  version: 1; title: string; columns: Column[]; rows: Cell[][]; chart?: Chart; citations: Ref[]; complete: boolean
}
export type Recipe = {
  version: 1; tool: string; args: Args; where: { key: string; values: (string | number | boolean)[] }[]
  fields: string[]; operation: Operation; chart?: Chart
}
export type WidgetSpec = { version: 1; id: string; kind: 'report'; recipe: Recipe; title: string }
export type Dashboard = { version: 1; widgets: WidgetSpec[] }

export type ToolDef = Readonly<{
  id: string; module: string; description: string; paths: readonly string[]; roles: readonly Role[]
  columns: readonly Column[]; params: Readonly<Record<string, 'year' | 'month' | 'date' | 'code' | 'text'>>
  required: readonly string[]; categories: readonly string[]; keywords: readonly string[]
  scope: Ref['scope']; operations: readonly Operation[]; statementTimeoutMs?: 3000 | 10000
}>
/** The host supplies only authorized source data and validated arguments, and attaches citations itself. */
export type Projection = { rows: Cell[][]; complete: boolean; total?: number }
export type Projector = (raw: unknown, args: Readonly<Args>) => Projection

const name = /^[a-z][a-zA-Z0-9]{0,63}$/
const identifier = (s: string) => name.test(s) && !Object.hasOwn(Object.prototype, s)
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))
const keys = (value: object, allowed: string) => Object.keys(value).every(k => allowed.split(' ').includes(k))
const list = (v: unknown, valid: (s: string) => boolean, min = 1): boolean =>
  Array.isArray(v) && v.length >= min && new Set(v).size === v.length &&
  Array.from(v).every(s => typeof s === 'string' && valid(s))
const oneOf = (...options: string[]) => (s: unknown) => typeof s === 'string' && options.includes(s)
const invalid = (): never => { throw new Error('invalid aiTools declaration') }

/** Check the loaded manifest, every physical source route, and the projector map together. */
export function validateAiTools({ manifest, routes, aiTools }: Plugin): void {
  const defs = manifest.aiTools === undefined ? [] : manifest.aiTools
  if (!Array.isArray(defs) || (aiTools !== undefined && !record(aiTools))) invalid()
  const seen = new Set<string>()
  for (const d of defs as readonly ToolDef[]) {
    if (!record(d) || !keys(d, 'id module description paths roles columns params required categories keywords scope operations statementTimeoutMs') ||
        typeof d.id !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(d.id) || !d.id.startsWith(manifest.id + '_') ||
        seen.has(d.id) || d.module !== manifest.id || !aiTools || !Object.hasOwn(aiTools, d.id) || typeof aiTools[d.id] !== 'function' ||
        typeof d.description !== 'string' || !d.description.trim() || d.description.trim().split(/\s+/).length > 25 ||
        !list(d.categories, oneOf('finance','fees','library','hostel','academic','attendance')) ||
        !list(d.keywords, k => !!k.trim() && k.trim() === k && k === k.toLowerCase()) ||
        !oneOf('institution','assigned','self')(d.scope) || !list(d.operations, oneOf('rows','sum','count','equal'))) invalid()
    seen.add(d.id)
    if (!record(d.params) || !Object.entries(d.params).every(([k, v]) => identifier(k) && typeof v === 'string' && oneOf('year','month','date','code','text')(v)) ||
        !list(d.required, k => Object.hasOwn(d.params, k), 0)) invalid()
    if (!Array.isArray(d.columns) || !d.columns.length || d.columns.length > 8 ||
        !d.columns.every(c => record(c) && keys(c, 'key label unit') && typeof c.key === 'string' && identifier(c.key) &&
          typeof c.label === 'string' && !!c.label.trim() && oneOf('text','count','paise','percent','date','boolean')(c.unit)) ||
        new Set(d.columns.map(c => c.key)).size !== d.columns.length) invalid()
    const longRead = d.id === 'finance_balance' || d.id === 'finance_budget'
    if ((d.statementTimeoutMs ?? 3000) !== (longRead ? 10000 : 3000)) invalid()
    if (manifest.routeRoles !== true || !list(d.roles, r => ROLES.includes(r as Role) && r !== 'pending' && r !== 'parent') ||
        !list(d.paths, p => /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(p) && p.length <= 64)) invalid()
    for (const path of d.paths) {
      const source = routes.filter(r => r.method === 'GET' && r.path === path)
      if (source.length !== 1 || source[0]!.raw || !d.roles.every(r => source[0]!.roles?.includes(r))) invalid()
    }
  }
  if (Object.keys(aiTools ?? {}).some(k => !seen.has(k))) invalid()
}

// Both manifests have already crossed a JSON archive boundary. Array order is significant.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (record(value)) return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]))
  return value
}

/** The second argument comes from the verified installation record, or null for an unverified install. */
export function registerAiTools(plugin: Plugin, verified: ModuleManifest | null): readonly ToolDef[] {
  if (!verified) return []
  validateAiTools(plugin)
  const loaded = plugin.manifest
  if (verified.id !== loaded.id || verified.version !== loaded.version || verified.routeRoles !== loaded.routeRoles ||
      JSON.stringify(canonical(verified.aiTools ?? [])) !== JSON.stringify(canonical(loaded.aiTools ?? []))) invalid()
  return loaded.aiTools ?? []
}
