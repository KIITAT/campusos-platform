/**
 * The student record's tabs copy each destination page's roles (academic cannot
 * import those modules). This fails when a page's roles change and the copy does not.
 *
 *   node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/student-360-links.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { STUDENT_AREAS } from '../packages/modules/academic/api/student-overview'
import { pages as examinations } from '../packages/modules/examinations/pages'
import { pages as fees } from '../packages/modules/fees/pages'
import { pages as mentoring } from '../packages/modules/mentoring/pages'
import { pages as skills } from '../packages/modules/skills/pages'
import { pages as documents } from '../packages/modules/documents/pages'
import { pages as hostel } from '../packages/modules/hostel/pages'

const PAGES = { examinations, fees, mentoring, skills, documents, hostel } as const

for (const a of STUDENT_AREAS) {
  test(`${a.label} tab offers the page to the roles the page lists`, () => {
    const rel = a.path.slice(`/m/${a.moduleId}`.length) || '/'
    const page = PAGES[a.moduleId as keyof typeof PAGES].find((p) => p.path === rel)
    assert.ok(page, `${a.moduleId} has no page ${rel}`)
    assert.deepEqual([...(page.roles ?? [])].sort(), [...a.roles].sort())
  })
}
