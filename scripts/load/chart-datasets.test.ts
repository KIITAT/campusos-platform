import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateDatasets, p95 } from './chart-datasets'

/** P2-27 b1.33: the 1.5 s gate on synthetic timing vectors; the real run is `chart-datasets.ts --runs 20` on the load copy. */

const ids = ['a:one', 'a:two']
const runs = (ms: number, n = 20) => Array.from({ length: n }, () => ({ ms, status: 'ok' }))

test('p95 of 20 runs is the 19th smallest observation', () => {
  assert.equal(p95(Array.from({ length: 20 }, (_, i) => i + 1)), 19)
  assert.equal(p95([5, 1, 3]), 5)
})

test('every declared dataset must appear with 20 clean runs under 1,500 ms', () => {
  assert.deepEqual(evaluateDatasets(ids, { 'a:one': runs(100), 'a:two': runs(1500) }).failures, [])
  assert.deepEqual(evaluateDatasets(ids, { 'a:one': runs(100) }).failures, ['a:two: not measured'])
  assert.deepEqual(evaluateDatasets(ids, { 'a:one': runs(100, 19), 'a:two': runs(100) }).failures, ['a:one: 19 runs, need 20'])
})

test('a timeout, a failed run, or a 19th sample at 1,501 ms fails the dataset', () => {
  const slow = [...runs(100, 18), { ms: 1501, status: 'ok' }, { ms: 1501, status: 'ok' }]
  assert.match(evaluateDatasets(ids, { 'a:one': slow, 'a:two': runs(100) }).failures[0]!, /a:one: p95 1501 ms/)
  const oneSlow = [...runs(100, 19), { ms: 9000, status: 'ok' }]
  assert.deepEqual(evaluateDatasets(ids, { 'a:one': oneSlow, 'a:two': runs(100) }).failures, [], 'one outlier in 20 stays inside p95')
  const timeout = [...runs(100, 19), { ms: 3000, status: 'timeout' }]
  assert.match(evaluateDatasets(ids, { 'a:one': timeout, 'a:two': runs(100) }).failures[0]!, /a:one: 1 run\(s\) not ok/)
})
