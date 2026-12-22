import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { test } from 'node:test'

/**
 * Admission, enrolment and fees never depend on the APAAR ID or the consent to
 * it (P1-08b, D15; FUNC-09). Only academic keeps them, the parents page shows them and
 * the guardian consent test names them: any other module naming APAAR is a
 * dependency by another door.
 */

const modules = join(import.meta.dirname, '..', 'packages', 'modules')
// Government reports: the NAD files carry the APAAR ID, read through academic's `apaarIdsWithin` only
// (decisions 2165, 2166, 2191). Exact files, never the folder; regulator/nad.test.ts keeps any source from naming the column, its field or `p.*`.
const nad = [join('regulator', 'api', 'nad.ts'), join('regulator', 'pages.ts'), join('regulator', 'nad.test.ts')]
const allowed = (path) =>
  path.startsWith(`academic${sep}`) || path === join('parents', 'pages.ts') || path === join('parents', 'guardians.test.ts') || nad.includes(path)

function* sources(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* sources(path)
    else if (entry.name.endsWith('.ts')) yield path
  }
}

test('no module but academic reads the APAAR ID or its consent', () => {
  const found = [...sources(modules)]
    .map((p) => relative(modules, p))
    .filter((p) => !allowed(p))
    .filter((p) => /apaar/i.test(readFileSync(join(modules, p), 'utf8')))
  assert.deepEqual(found, [], `these files name APAAR: ${found.join(', ')}`)
})
