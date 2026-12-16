import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compareArchiveMembers, snapshotDirectory } from './chart-archive-baseline.mjs'

/**
 * Immutable module versions (P1-15g.1, NEW-38, NEW-463): a published archive version is never republished with
 * different bytes. Compares every member (plugin.json, server.mjs, migrations) of the candidate archives with a
 * baseline and fails any module whose bytes changed without a higher version. Signatures and tar packaging time
 * are not members, so they never count. The baseline is a directory of unpacked `dist/plugins`, or a git ref
 * (the latest shipped tag) that this script packs in a temporary worktree.
 *
 *   node scripts/archive-version-gate.mjs --baseline <dir> [--current dist/plugins] [--scope a,b]
 *   node scripts/archive-version-gate.mjs --baseline-ref v0.14.0 [--scope a,b]
 *   node scripts/archive-version-gate.mjs --latest-release [--exclude-tag v0.15.0]
 */

/** Release tags can live outside the candidate's history. Skip the tag being published. */
export function latestReleaseTag(root, excludeTag) {
  return execFileSync('git', ['tag', '--list', '--sort=-v:refname', 'v*'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .find((tag) => tag && tag !== excludeTag)
}

/** `{ failures, unchanged }` for two snapshots; `scope` limits it to the named modules. */
export function gate(before, after, { scope } = {}) {
  const known = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const id of scope ?? []) if (!known.has(id)) throw new Error(`unknown module ${id}`)
  const pick = (s) => (scope?.length ? Object.fromEntries(Object.entries(s).filter(([id]) => scope.includes(id))) : s)
  const [b, a] = [pick(before), pick(after)]
  const changes = compareArchiveMembers(b, a)
  const failures = changes.filter((c) => !c.versionOk).map((c) => c.reason ? `${c.id}: ${c.reason}` : `${c.id}: ${c.members.join(', ')} changed but version ${b[c.id].version} was not raised`)
  const changed = new Set(changes.map((c) => c.id))
  return { failures, unchanged: Object.keys(a).filter((id) => !changed.has(id) && b[id]).sort(), changed: [...changed].sort() }
}

/** Packs the platform at `ref` in a temporary worktree and returns its dist/plugins directory and SHA. */
function packBaseline(ref, root) {
  const dir = mkdtempSync(join(tmpdir(), 'archive-baseline-'))
  const sha = execFileSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: root, encoding: 'utf8' }).trim()
  execFileSync('git', ['worktree', 'add', '--detach', dir, sha], { cwd: root, stdio: 'inherit' })
  execFileSync('pnpm', ['install', '--frozen-lockfile'], { cwd: dir, stdio: 'inherit' })
  execFileSync('pnpm', ['pack:plugins'], { cwd: dir, stdio: 'inherit' })
  return { dir, sha, out: join(dir, 'dist', 'plugins') }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const arg = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined)
  const root = resolve(import.meta.dirname, '..')
  const scope = (arg('--scope') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const current = resolve(arg('--current') ?? join(root, 'dist', 'plugins'))
  let baseline = arg('--baseline')
  let worktree = null
  let baselineRef = arg('--baseline-ref')
  if (!baseline && !baselineRef && process.argv.includes('--latest-release')) {
    const candidateTag = arg('--exclude-tag') ?? (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined)
    baselineRef = latestReleaseTag(root, candidateTag)
    if (!baselineRef) {
      console.log('no shipped tag yet; nothing to compare')
      process.exit(0)
    }
  }
  if (!baseline && baselineRef) {
    worktree = packBaseline(baselineRef, root)
    baseline = worktree.out
    console.log(`baseline ${baselineRef} at ${worktree.sha}`)
  }
  if (!baseline || !existsSync(baseline) || !existsSync(current)) {
    console.error('usage: --baseline <dir> | --baseline-ref <ref> | --latest-release [--current <dir>] [--scope a,b]; both directories must exist')
    process.exit(2)
  }
  try {
    const { failures, changed, unchanged } = gate(snapshotDirectory(baseline), snapshotDirectory(current), { scope })
    for (const f of failures) console.log(`FAIL ${f}`)
    console.log(`${changed.length} changed, ${unchanged.length} unchanged, ${failures.length} without a higher version`)
    process.exitCode = failures.length ? 1 : 0
  } finally {
    if (worktree) {
      try { execFileSync('git', ['worktree', 'remove', '--force', worktree.dir], { cwd: root }) } catch { rmSync(worktree.dir, { recursive: true, force: true }) }
    }
  }
}
