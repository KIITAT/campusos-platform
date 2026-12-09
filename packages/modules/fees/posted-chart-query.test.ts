import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import { postedSql } from './api/books'

const dialect = new PgDialect()
const text = (f: Parameters<typeof postedSql>[0]) => dialect.sqlToQuery(postedSql(f))
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const BRANCHES = 7

// The seven document branches of the books each carry the term predicate, so a set of terms never widens one of them.
test('a bounded term set binds every union branch', () => {
  const q = text({ termIds: [A, B] })
  assert.equal(q.params.length, BRANCHES * 2)
  assert.equal([...q.sql.matchAll(/ in \(\$\d+::uuid, \$\d+::uuid\)/g)].length, BRANCHES)
  assert.deepEqual(q.params, [A, B, A, B, A, B, A, B, A, B, A, B, A, B])
})

test('a one-term set binds the same branches as the single term', () => {
  const one = text({ termId: A })
  const set = text({ termIds: [A] })
  assert.equal(set.params.length, one.params.length)
  assert.deepEqual(set.params, one.params)
})

test('an empty, oversized, duplicated or doubled term filter fails closed', () => {
  assert.throws(() => postedSql({ termIds: [] }), /term/)
  assert.throws(() => postedSql({ termIds: [A, B, A, B, A] }), /term/)
  assert.throws(() => postedSql({ termIds: [A, A] }), /term/)
  assert.throws(() => postedSql({ termIds: [A], termId: B }), /term/)
  assert.throws(() => postedSql({ termIds: ['x; drop table fee_invoices'] }), /term/)
})
