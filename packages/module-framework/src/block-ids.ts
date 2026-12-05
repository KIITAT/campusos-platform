import type { PluginPage } from './pages'

/** The id a module gives a figure, a counted shortcut or a chart on its landing page (P2-26). */
export const BLOCK_ID = /^[a-z][a-z0-9-]{0,39}$/

/**
 * Every block id the pages show, as `<moduleId>:<id>`, over each fixture in
 * `datas` (so a conditional item shows in at least one). A page that
 * cannot draw from a fixture is skipped, except a menu landing page (path /), which must draw; and a page that
 * repeats an id within a fixture, is an error (NEW-573). Test helper.
 */
export function collectBlockIds(moduleId: string, pages: PluginPage[], datas: Record<string, unknown>[]): string[] {
  const found: string[] = []
  for (const page of pages) {
    const seen = new Set<string>()
    let drawn = 0
    for (const data of datas) {
      let sections
      try { sections = page.sections(data) } catch { continue }
      drawn++
      const own = new Set<string>()
      for (const s of sections) {
        const ids = s.kind === 'figures' ? s.figures.map(f => f.id)
          : s.kind === 'shortcuts' ? s.items.map(i => i.id)
          : s.kind === 'chart' ? [s.id] : []
        for (const id of ids) {
          if (id === undefined) continue
          if (own.has(id)) throw new Error(`duplicate block id ${moduleId}:${id} on ${page.path}`)
          own.add(id)
          seen.add(id)
        }
      }
    }
    if (page.menu && page.path === '/' && drawn === 0) throw new Error(`no fixture draws the menu page ${moduleId}${page.path}`)
    for (const id of seen) found.push(`${moduleId}:${id}`)
  }
  return found
}

/**
 * The committed registry may gain modules and ids but never lose one: a saved dashboard
 * names these ids for ever. `base` is the registry as last released.
 */
export function assertGrowOnly(current: Record<string, readonly string[]>, base: Record<string, readonly string[]>): void {
  if (!base || typeof base !== 'object') throw new Error('block-ids comparison base is missing')
  const missing: string[] = []
  for (const [moduleId, ids] of Object.entries(base)) {
    const now = new Set(current[moduleId] ?? [])
    for (const id of ids) if (!now.has(id)) missing.push(`${moduleId}:${id}`)
  }
  if (missing.length) throw new Error(`block ids were removed from the registry: ${missing.join(', ')}`)
}
