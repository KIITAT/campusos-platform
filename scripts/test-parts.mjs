import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Which part of the CI test job runs which package (TESTSPEED). Balanced on measured seconds; part 1 also runs the
 * tests under scripts/. A new package goes into the lightest part: every part fails until it is in exactly one.
 *
 *   node scripts/test-parts.mjs <part> <number of parts>   prints the turbo filters of that part
 */

const m = (...ids) => ids.map((id) => `@campusos/module-${id}`)

export const PARTS = [
  [...m('hostel', 'ceremonies', 'learning', 'academic', 'chat', 'placement', 'documents', 'alumni', 'feedback'), '@campusos/money'],
  m('pos', 'meetings', 'hr', 'attendance', 'timetable', 'projects', 'transport', 'framework', 'care', 'skills', 'charts'),
  [...m('fees', 'notices', 'examinations', 'parents', 'payments', 'reports', 'enrollment', 'quizzes'), '@campusos/api-contracts'],
  [...m('finance', 'regulator', 'library', 'crm', 'admissions', 'mentoring', 'approvals', 'helpdesk'), '@campusos/db'],
]

/** The names of the packages pnpm-workspace.yaml lists. */
export function workspacePackages(root = resolve(import.meta.dirname, '..')) {
  return ['packages', 'packages/modules'].flatMap((dir) =>
    readdirSync(join(root, dir))
      .map((d) => join(root, dir, d, 'package.json'))
      .filter((f) => existsSync(f))
      .map((f) => JSON.parse(readFileSync(f, 'utf8')).name),
  )
}

export function problems(parts, names, total) {
  const listed = parts.flat()
  return [
    ...(total === parts.length ? [] : [`the matrix has ${total} parts, this file ${parts.length}`]),
    ...names.filter((n) => !listed.includes(n)).map((n) => `${n} is in no part`),
    ...[...new Set(listed)].flatMap((n) => {
      const times = listed.filter((x) => x === n).length
      return [...(times > 1 ? [`${n} is in ${times} parts`] : []), ...(names.includes(n) ? [] : [`${n} is not in the workspace`])]
    }),
  ]
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [part, total] = process.argv.slice(2).map(Number)
  const found = problems(PARTS, workspacePackages(), total)
  if (!PARTS[part - 1]) found.push(`there is no part ${part}`)
  if (found.length) {
    console.error(found.join('\n'))
    process.exit(1)
  }
  console.log(PARTS[part - 1].map((n) => `--filter=${n}`).join(' '))
}
