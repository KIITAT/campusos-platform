import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertDrawn, evaluateLanding, LANDINGS } from './landing-charts'

/** P2-27a step 10: the 1.5 s gate for landing charts on synthetic timing vectors; the real run is `landing-charts.ts --runs 20`. */

const runs = (ms: number, n = 20, status = 'ok') => Array.from({ length: n }, () => ({ ms, status }))
const all = (r: ReturnType<typeof runs>) => Object.fromEntries(LANDINGS.map((l) => [l.id, r]))

test('the seven shipped candidates are named by module and slug', () => {
  assert.deepEqual(LANDINGS.map((l) => l.id), [
    'fees:posted-by-term', 'attendance:sessions-by-day', 'hostel:beds-by-block',
    'library:circulation-by-week', 'hr:staff-by-employment', 'admissions:applications-by-status', 'examinations:exams-by-kind',
  ])
})

test('twenty clean runs under 1,500 ms pass every landing', () => {
  assert.deepEqual(evaluateLanding(all(runs(100))).failures, [])
})

test('a timed-out run, a missing landing or a 19th sample at 1,501 ms fails', () => {
  const slow = [...runs(100, 18), { ms: 1501, status: 'ok' }, { ms: 1501, status: 'ok' }]
  assert.match(evaluateLanding({ ...all(runs(100)), 'hr:staff-by-employment': slow }).failures[0]!, /hr:staff-by-employment: p95 1501 ms/)
  assert.match(evaluateLanding({ ...all(runs(100)), 'fees:posted-by-term': [...runs(100, 19), { ms: 3000, status: 'timeout' }] }).failures[0]!, /1 run\(s\) not ok/)
  const missing = all(runs(100)); delete missing['hostel:beds-by-block']
  assert.deepEqual(evaluateLanding(missing).failures, ['hostel:beds-by-block: not measured'])
})

test('a landing read that returns no rows, or only zeros, is not a pass', () => {
  assert.throws(() => assertDrawn({}), /empty/)
  assert.throws(() => assertDrawn({ p227_x: [] }), /empty/)
  assert.throws(() => assertDrawn({ p227_x: [{ term: 'T1', billedPaise: 0, collectedPaise: 0 }] }), /all zero/)
  assert.doesNotThrow(() => assertDrawn({ p227_x: [{ term: 'T1', billedPaise: 5, collectedPaise: 0 }] }))
})
