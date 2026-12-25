// Stops new fixed values of one country (P2-30, D2496). It counts matching lines per file and rule and compares them with
// locale-lint.baseline.json: a count may not rise, and a count that falls must be written down, so the baseline only shrinks.
// A line with "locale-ok: <reason>" is not counted.   node scripts/locale-lint.mjs [--write] [--root <dir>]
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const RULES = {
  zone: /Asia\/Kolkata|\+05:30|330 ?\* ?60|19_?800_?000/,
  'utc-day': /toISOString\(\)\.slice\(0, ?(4|7|10)\)/,
  'local-parts': /\bget(UTC)?(FullYear|Month|Date)\(/,
  'sql-today': /\bcurrent_date\b|\bnow\(\)::date/i,
  rupee: /₹|\bRs\.? |['"`]INR\b/,
  locale: /\ben-(IN|US)\b/,
  lakh: /\blakh|\bcrore/i,
  'minor-units': /minorUnits = 2/,
}
const READ = /\.(ts|tsx|js|mjs|sql)$/
const SKIP = /\.test\.|(^|\/)(tests?|fixtures|e2e|load)\/|(^|\/)migrations\/meta\/|^scripts\/locale-lint\.mjs$/

const at = process.argv.indexOf('--root')
const root = resolve(at > 0 ? process.argv[at + 1] : join(import.meta.dirname, '..'))
const baselineFile = join(root, 'scripts', 'locale-lint.baseline.json')

const counts = {}
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0')
for (const path of files.filter((f) => READ.test(f) && !SKIP.test(f)).sort()) {
  if (!existsSync(join(root, path))) continue
  for (const line of readFileSync(join(root, path), 'utf8').split('\n')) {
    if (/locale-ok: \s*\S.{3,}\S/.test(line)) continue
    for (const [rule, pattern] of Object.entries(RULES)) {
      if (pattern.test(line)) (counts[path] ??= {})[rule] = (counts[path][rule] ?? 0) + 1
    }
  }
}

if (process.argv.includes('--write')) {
  writeFileSync(baselineFile, JSON.stringify(counts, null, 1) + '\n')
} else {
  const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'))
  const changed = []
  for (const path of new Set([...Object.keys(baseline), ...Object.keys(counts)])) {
    for (const rule of Object.keys(RULES)) {
      const was = baseline[path]?.[rule] ?? 0
      const is = counts[path]?.[rule] ?? 0
      if (was !== is) changed.push(`${path}: ${rule} ${was} -> ${is}`)
    }
  }
  if (changed.length) {
    console.error(changed.sort().join('\n'))
    console.error('\nA count that rose is a new fixed value: read it from the organisation profile, or end the line with "locale-ok: <reason>".')
    console.error('A count that fell is progress: run `node scripts/locale-lint.mjs --write` and commit the baseline.')
    process.exit(1)
  }
}
