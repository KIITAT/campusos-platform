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
