import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createRequire } from 'node:module'
import { classroom, cleanup, ownerClient, portalOn } from './fixtures.test'

/**
 * NEW-2652: a student's homework list read every post of the institution to find
 * the few of one class. It must start from the student's own sections and what
 * they handed in, however much other classes have written.
 */

after(cleanup)

// pg is the db package's driver, not this module's.
const require = createRequire(`${import.meta.dirname}/../../db/package.json`)
type Sent = { text: string; values: unknown[] }
type Client = { connect(): Promise<void>; query(q: unknown, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
const pg = require('pg') as { Client: (new (o: { connectionString?: string }) => Client) & { prototype: { query: (...a: unknown[]) => unknown } } }
type Node = { 'Relation Name'?: string; 'Actual Loops': number; 'Actual Rows': number; 'Rows Removed by Filter'?: number; Plans?: Node[] }

const day = new Date().toISOString().slice(0, 10)

test("a student's homework list does not read other classes' posts (NEW-2652)", async () => {
  const { createPost, studentPosts } = await import('./api')
  const mine = await classroom()
  await portalOn(mine.id)
  const { id } = await createPost(mine.actor('teacher'), { target: `offering:${mine.offering}`, kind: 'homework', title: 'Sums', body: 'Page 4', forDate: day, dueAt: `${day}T23:59`, timeZone: 'UTC' })
  const owner = await ownerClient()
  try {
    // A hundred other sections of the same institution, which the student is not in, with 300 posts each.
    await owner.query(
      `insert into academic_sections (institution_id, program_id, label, admission_year) select $1, $2, 'S' || g, 2026 from generate_series(1, 100) g`,
      [mine.id, mine.program],
    )
    await owner.query(
      `insert into academic_offerings (institution_id, term_id, course_id, section_id) select $1, $2, $3, id from academic_sections where institution_id = $1 and id <> $4`,
      [mine.id, mine.term, mine.course, mine.section],
    )
    await owner.query(
      `insert into learn_spaces (institution_id, kind, offering_id) select $1, 'class', id from academic_offerings where institution_id = $1 and id <> $2`,
      [mine.id, mine.offering],
    )
    await owner.query(
      `insert into learn_posts (institution_id, space_id, kind, title, for_date, time_zone, due_at)
       select s.institution_id, s.id, 'homework', 'Theirs', current_date - (g % 300), 'UTC', now() + interval '1 day'
         from learn_spaces s, generate_series(1, 300) g where s.institution_id = $1 and s.offering_id <> $2`,
      [mine.id, mine.offering],
    )
    for (const t of ['learn_spaces', 'academic_offerings', 'academic_section_members']) await owner.query(`analyze ${t}`)
    await owner.query('analyze learn_posts')
  } finally {
    await owner.end()
  }

  let sent: Sent | undefined
  const real = pg.Client.prototype.query
  pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0] as string | { text: string; values?: unknown[] }
    const text = typeof first === 'string' ? first : first.text
    if (/from learn_posts p\b/.test(text)) sent = { text, values: (Array.isArray(args[1]) ? args[1] : (first as { values?: unknown[] }).values) ?? [] }
    return real.apply(this, args)
  }
  let listed: string[]
  try {
    listed = (await studentPosts(mine.actor('student'), mine.people.student.id)).items.map((p) => p.postId)
  } finally {
    pg.Client.prototype.query = real
  }
  assert.deepEqual(listed, [id])

  const app = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await app.connect()
  let read = 0
  try {
    await app.query('begin')
    await app.query(`select set_config('app.institution_id', $1, true)`, [mine.id])
    const { rows } = await app.query(`explain (analyze, format json) ${sent!.text}`, sent!.values)
    const walk = (p: Node) => {
      if (p['Relation Name'] === 'learn_posts') read += (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops']
      p.Plans?.forEach(walk)
    }
    walk((rows[0]!['QUERY PLAN'] as [{ Plan: Node }])[0].Plan)
    await app.query('rollback')
  } finally {
    await app.end()
  }
  assert.ok(read <= 10, `rows read from learn_posts: ${read}`)
})
