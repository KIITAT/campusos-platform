import type { PluginPage } from './plugin'

/** The id a module gives a figure, a counted shortcut or a chart on its landing page (P2-26). */
export const BLOCK_ID = /^[a-z][a-z0-9-]{0,39}$/

/**
 * Every block id the pages show, as `<moduleId>:<id>`, over each fixture in
 * `datas` (so a conditional item shows in at least one). A page that cannot
 * draw from a fixture carries no ids for it and is skipped. Test helper.
 */
export function collectBlockIds(moduleId: string, pages: PluginPage[], datas: Record<string, unknown>[]): string[] {
  const found: string[] = []
  for (const page of pages) {
    const seen = new Set<string>()
    for (const data of datas) {
      let sections
      try { sections = page.sections(data) } catch { continue }
      for (const s of sections) {
        const ids = s.kind === 'figures' ? s.figures.map(f => f.id)
          : s.kind === 'shortcuts' ? s.items.map(i => i.id)
          : s.kind === 'chart' ? [s.id] : []
        for (const id of ids) if (id !== undefined) seen.add(id)
      }
    }
    for (const id of seen) found.push(`${moduleId}:${id}`)
  }
  return found
}
