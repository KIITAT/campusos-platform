import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Compare every shipped plugin archive member by member (NEW-601).
 * Members are plugin.json, server.mjs and migrations. Ignore the pack-time
 * version in plugin.json and the outer tar metadata. A changed, added or
 * removed member needs a higher advertised version.
 */
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

export function hashArchiveMembers(names, read) {
  const members = {}
  let version = null
  for (const name of names) {
    const bytes = read(name)
    if (name === 'plugin.json') {
      const plugin = JSON.parse(bytes.toString('utf8'))
      version = plugin.manifest?.version ?? null
      delete plugin.version
      members[name] = sha256(JSON.stringify(plugin))
    } else {
      members[name] = sha256(bytes)
    }
  }
  return { version, members }
}

const parts = (v) => String(v).split('.').map((n) => Number.parseInt(n, 10) || 0)
export function versionGreater(a, b) {
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}

/** One entry per module whose members differ (or that vanished). */
export function compareArchiveMembers(before, after) {
  const out = []
  for (const id of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[id]
    const a = after[id]
    if (!a) {
      out.push({ id, members: Object.keys(b.members).sort(), versionOk: false, reason: 'module removed' })
      continue
    }
    if (!b) {
      out.push({ id, members: [], versionOk: true, reason: 'new module' })
      continue
    }
    const names = [...new Set([...Object.keys(b.members), ...Object.keys(a.members)])].sort()
    const members = names.filter((n) => b.members[n] !== a.members[n])
    if (members.length) out.push({ id, members, versionOk: versionGreater(a.version, b.version) })
  }
  return out
}

function walk(dir, prefix = '') {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p, `${prefix}${n}/`) : [`${prefix}${n}`]
  })
}

/** Read `dist/plugins`-style directories: <id>/{plugin.json,server.mjs,migrations/*}. */
export function snapshotDirectory(root) {
  const out = {}
  for (const id of readdirSync(root)) {
    const dir = join(root, id)
    if (!statSync(dir).isDirectory() || !existsSync(join(dir, 'plugin.json'))) continue
    const names = walk(dir).filter((n) => n === 'plugin.json' || n === 'server.mjs' || n.startsWith('migrations/'))
    out[id] = hashArchiveMembers(names, (n) => readFileSync(join(dir, n)))
  }
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const arg = (k) => process.argv[process.argv.indexOf(k) + 1]
  const [b, a] = [arg('--before'), arg('--after')]
  if (!b || !a) throw new Error('usage: --before <dir> --after <dir>')
  const changes = compareArchiveMembers(snapshotDirectory(b), snapshotDirectory(a))
  for (const c of changes) console.log(`${c.versionOk ? 'ok  ' : 'FAIL'} ${c.id}: ${c.reason ?? c.members.join(', ')}`)
  const bad = changes.filter((c) => !c.versionOk)
  console.log(`${changes.length} changed module(s), ${bad.length} without a higher version`)
  process.exit(bad.length ? 1 : 0)
}
