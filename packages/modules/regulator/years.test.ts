import { test } from 'node:test'
import assert from 'node:assert/strict'
import { academicYearLabel, academicYearOf, financialYearOf } from './api/years'

/** One rule for every return (P3-01c, decision 2180). */

test('June starts the academic year', () => {
  assert.equal(academicYearOf('2026-05-31'), 2025)
  assert.equal(academicYearOf('2026-06-01'), 2026)
  assert.equal(academicYearOf('2026-12-31'), 2026)
  assert.equal(academicYearOf('2027-01-01'), 2026)
  assert.equal(academicYearLabel(2026), '2026-27')
  assert.equal(academicYearLabel(1999), '1999-00')
})

test('April starts the financial year', () => {
  assert.equal(financialYearOf('2026-03-31'), 2025)
  assert.equal(financialYearOf('2026-04-01'), 2026)
  assert.equal(financialYearOf('2027-03-31'), 2026)
})
