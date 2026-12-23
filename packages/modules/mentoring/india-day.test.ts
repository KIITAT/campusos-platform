import { test } from 'node:test'
import assert from 'node:assert/strict'
import { indiaDay } from './api/clock'

// P2-30 cut 0 (NEW-1561): 00:30 on 1 December in India is still 30 November in UTC.
test("today is India's day, not the UTC day", () => {
  assert.equal(indiaDay(new Date('2026-11-30T19:00:00Z')), '2026-12-01')
  assert.equal(indiaDay(new Date('2026-11-30T18:00:00Z')), '2026-11-30')
})
