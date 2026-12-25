import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

// NEW-2195: drizzle applies a migration only when its `when` is higher than the newest one already
// applied. An entry that is not higher than the one before is skipped on an existing database, without
// an error, while a new database gets it.
const dir = new URL('../migrations/', import.meta.url)
const { entries } = JSON.parse(readFileSync(new URL('meta/_journal.json', dir), 'utf8')) as {
  entries: { idx: number; when: number; tag: string }[]
}
const files = (path: string, end: string): string[] =>
  readdirSync(new URL(path, dir)).filter((name) => name.endsWith(end)).sort()

test('every core migration is later than the one before it', () => {
  for (const [i, entry] of entries.entries()) {
    const before = entries[i - 1]
    if (before) assert.ok(entry.when > before.when, `${entry.tag} (${entry.when}) is not after ${before.tag} (${before.when})`)
  }
})

test('the core journal, its files and their numbers agree', () => {
  for (const [i, entry] of entries.entries()) {
    assert.equal(entry.idx, i, `${entry.tag} is at place ${i} and says ${entry.idx}`)
    assert.ok(entry.tag.startsWith(`${String(i).padStart(4, '0')}_`), `${entry.tag} does not carry the number ${i}`)
  }
  assert.deepEqual(files('', '.sql'), entries.map((e) => `${e.tag}.sql`))
  assert.deepEqual(files('meta/', '_snapshot.json'), entries.map((e) => `${e.tag.slice(0, 4)}_snapshot.json`))
})
