import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fill, settings, wanted } from './college'

test('the size of the college follows from the number of students', () => {
  const s = settings({ COLLEGE_TODAY: '2026-12-26' })
  assert.deepEqual([s.n, s.sections, s.teachers, s.staff, s.parents, s.depts], [20000, 500, 1200, 800, 30000, 40])
  assert.equal(settings({ COLLEGE_STUDENTS: '400' }).teachers, 60)
  for (const bad of ['0', '90', 'many', '-40']) assert.throws(() => settings({ COLLEGE_STUDENTS: bad }), /COLLEGE_STUDENTS/)
  assert.throws(() => settings({ COLLEGE_TODAY: "2026'; drop" }), /COLLEGE_TODAY/)
  assert.throws(() => settings({ COLLEGE_MODULES: "fees'; drop" }), /COLLEGE_MODULES/)
})

test('a file runs only when every module it names is chosen', () => {
  assert.ok(wanted('25-fees+finance.sql', 'all'))
  assert.ok(wanted('25-fees+finance.sql', 'academic,fees,finance'))
  assert.ok(!wanted('25-fees+finance.sql', 'academic,fees'))
  assert.ok(wanted('90-finish.sql', 'fees'))
})

test('placeholders are filled, casts are left alone', () => {
  const s = settings({ COLLEGE_STUDENTS: '400', COLLEGE_TODAY: '2026-12-26' })
  assert.equal(fill("select :n::int, date ':today', x::text", s), "select 400::int, date '2026-12-26', x::text")
})
