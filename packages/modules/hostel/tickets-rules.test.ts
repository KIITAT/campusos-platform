import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  actingLevel,
  breached,
  canActOn,
  canMove,
  DEFAULT_CATEGORIES,
  levelMinutes,
  slaMinutes,
  type TicketStatus,
} from './api/tickets-rules'

const cat = (code: string) => DEFAULT_CATEGORIES.find((c) => c.code === code)!

test('sla minutes by priority for water (240): urgent 120, high 180, normal 240, low 360', () => {
  const w = cat('water').resolveMinutes
  assert.equal(w, 240)
  assert.deepEqual(
    (['urgent', 'high', 'normal', 'low'] as const).map((p) => slaMinutes(w, p)),
    [120, 180, 240, 360],
  )
})

test('furniture normal is 4320', () => {
  assert.equal(slaMinutes(cat('furniture').resolveMinutes, 'normal'), 4320)
})

test('rounding up: 45 minutes low is 68', () => {
  assert.equal(slaMinutes(45, 'low'), 68)
  assert.equal(levelMinutes(45, 'low'), 68)
})

test('default categories follow D1372', () => {
  assert.deepEqual(
    DEFAULT_CATEGORIES.map((c) => [c.code, c.resolveMinutes, c.escalateAfterMinutes]),
    [
      ['water', 240, 60], ['electrical', 240, 60], ['plumbing', 480, 120], ['cleaning', 1440, 360],
      ['internet', 1440, 360], ['pest', 1440, 360], ['furniture', 4320, 1440], ['other', 4320, 1440],
    ],
  )
})

test('every status pair in a table: exactly the moves of D1374 are allowed', () => {
  const all: TicketStatus[] = ['open', 'acknowledged', 'in_progress', 'resolved', 'closed', 'cancelled']
  const allowed: Record<string, string[]> = {
    open: ['acknowledged', 'in_progress', 'resolved', 'cancelled'],
    acknowledged: ['in_progress', 'resolved', 'cancelled'],
    in_progress: ['resolved'],
    resolved: ['closed', 'open'],
    closed: [],
    cancelled: [],
  }
  let n = 0
  for (const from of all) {
    for (const to of all) {
      n++
      assert.equal(canMove(from, to), allowed[from]!.includes(to), `${from} to ${to}`)
    }
  }
  assert.equal(n, 36)
})

test('breached only for open, acknowledged, in_progress below level 4 at or after levelDueAt', () => {
  const now = new Date('2026-12-01T10:00:00Z')
  const due = new Date(now)
  const later = new Date(now.getTime() + 1)
  for (const status of ['open', 'acknowledged', 'in_progress'] as const) {
    assert.equal(breached({ status, level: 0, levelDueAt: due }, now), true)
    assert.equal(breached({ status, level: 3, levelDueAt: later }, now), false)
    assert.equal(breached({ status, level: 4, levelDueAt: due }, now), false)
  }
  for (const status of ['resolved', 'closed', 'cancelled'] as const) {
    assert.equal(breached({ status, level: 0, levelDueAt: due }, now), false)
  }
})

test('actingLevel precedence admin over estate over chief over block over floor; unscoped staff is chief', () => {
  const none = { admin: false, estate: false, chief: false, block: false, floor: false, unscopedStaff: false }
  assert.equal(actingLevel({ ...none, admin: true, estate: true, chief: true, block: true, floor: true }), 4)
  assert.equal(actingLevel({ ...none, estate: true, chief: true, block: true, floor: true }), 3)
  assert.equal(actingLevel({ ...none, chief: true, block: true, floor: true }), 2)
  assert.equal(actingLevel({ ...none, block: true, floor: true }), 1)
  assert.equal(actingLevel({ ...none, floor: true }), 0)
  assert.equal(actingLevel({ ...none, unscopedStaff: true }), 2)
  assert.equal(actingLevel(none), null)
})

test('canActOn lower may not act on higher, higher may act on lower', () => {
  assert.equal(canActOn(0, 1), false)
  assert.equal(canActOn(1, 1), true)
  assert.equal(canActOn(2, 0), true)
  assert.equal(canActOn(null, 0), false)
})
