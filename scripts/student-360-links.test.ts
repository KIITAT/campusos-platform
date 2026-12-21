/**
 * The student record's tabs copy each destination page's roles and purpose
 * (academic cannot import those modules). This fails when a page's roles change,
 * when the operation behind it checks another purpose, or when the page stops
 * reading `studentId`.
 *
 *   node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/student-360-links.test.ts
 */
import { readFileSync } from 'node:fs'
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

/** The source of the page itself (hostel wraps its loaders, so the loaded function is no place to look). */
const PAGE_FILE: Record<string, string> = { Marks: 'examinations/cycle-pages.ts' }

/** Where each destination's access check lives: the file and the function whose body names the purpose. */
const CHECK: Record<string, [file: string, fn: string]> = {
  Marks: ['examinations/api/cycle.ts', 'studentPerformance'],
  Fees: ['fees/api/operations.ts', 'readLedger'],
  Mentoring: ['mentoring/api/operations.ts', 'assertMentorOf'],
  Skills: ['skills/api/operations.ts', 'profile'],
  Documents: ['documents/api/files.ts', 'listDocuments'],
  Hostel: ['hostel/api/resident.ts', 'residentView'],
}

function body(file: string, fn: string): string {
  const src = readFileSync(new URL(`../packages/modules/${file}`, import.meta.url), 'utf8')
  const at = src.search(new RegExp(`function ${fn}\\(`))
  assert.ok(at >= 0, `${file} has no function ${fn}`)
  const end = src.indexOf('\n}\n', at)
  return src.slice(at, end < 0 ? undefined : end)
}

for (const a of STUDENT_AREAS) {
  const page = () => {
    const rel = a.path.slice(`/m/${a.moduleId}`.length) || '/'
    const found = PAGES[a.moduleId as keyof typeof PAGES].find((p) => p.path === rel)
    assert.ok(found, `${a.moduleId} has no page ${rel}`)
    return found
  }
  test(`${a.label} tab offers the page to the roles the page lists`, () => {
    assert.deepEqual([...(page().roles ?? [])].sort(), [...a.roles].sort())
  })
  test(`${a.label} tab asks for the purpose the operation behind the page checks`, () => {
    const [file, fn] = CHECK[a.label]!
    const code = body(file, fn)
    if (a.purpose) assert.ok(code.includes(`'${a.purpose}'`), `${fn} does not check '${a.purpose}'`)
    else assert.ok(!code.includes('assertCanAccessStudent') && code.includes('assertStudentInScope'), `${fn} now checks a purpose: name it in STUDENT_AREAS`)
  })
  test(`${a.label} page reads studentId`, () => {
    const rel = a.path.slice(`/m/${a.moduleId}`.length) || '/'
    const src = readFileSync(new URL(`../packages/modules/${PAGE_FILE[a.label] ?? `${a.moduleId}/pages.ts`}`, import.meta.url), 'utf8')
    const at = src.indexOf(`path: '${rel}',`)
    assert.ok(at >= 0, `no page source for ${rel}`)
    const next = src.slice(at + 1).search(/\n {2}(\{|screen\()/)
    assert.match(src.slice(at, next < 0 ? undefined : at + 1 + next), /studentId/)
  })
}
