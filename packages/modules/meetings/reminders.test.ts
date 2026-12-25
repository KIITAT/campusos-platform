import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { withTenant } from '@campusos/db'
import { at, cleanup, college, ownerClient } from './fixtures.test'
import { cancelMeeting, createMeeting, joinMeeting, setSettings, tick } from './api'
import { jobs } from './jobs'

const LINK = 'https://zoom.us/j/98765432123?pwd=MARKER7f3a'
let owner: Awaited<ReturnType<typeof ownerClient>>
before(async () => { owner = await ownerClient() })
after(async () => { await cleanup(); await owner.end() })

type College = Awaited<ReturnType<typeof college>>
async function ready() {
  const c = await college()
  await setSettings(c.actor(0), { timeZone: 'Asia/Dubai' })
  return c
}
const create = async (c: College, emails = c.people[2]!.email!) =>
  (await createMeeting(c.actor(1), { title: 'Planning', link: LINK, startsAt: at(400), endsAt: at(460), emails })).id
/** Moves a meeting, as the clock would. */
const move = (id: string, startMin: number) =>
  owner.query(`update meetings set starts_at = now() + make_interval(mins => $2), ends_at = now() + make_interval(mins => $2 + 60), reminded_at = null where id = $1`, [id, startMin])
const run = (c: College) => withTenant(c.id, (tx) => tick(tx, c.id))
const reminders = async (c: College) => (await owner.query(`select user_id, title, body, link from notifications where institution_id = $1 and title like 'Online meeting at %' order by user_id`, [c.id])).rows
const sorted = (c: College, ...i: number[]) => i.map((n) => c.people[n]!.id).sort()

test('the job is every five minutes, for administrators, and runs the tick', () => {
  assert.deepEqual(jobs.map((j) => [j.kind, j.everyMinutes, j.roles]), [['meetings.tick', 5, ['institution_admin', 'super_admin']]])
})

test('a meeting is announced once', async () => {
  const c = await ready()
  const id = await create(c)
  await move(id, 10)
  assert.deepEqual(await run(c), { reminded: 1, cleared: 0 })
  assert.deepEqual(await run(c), { reminded: 0, cleared: 0 })
  const rows = await reminders(c)
  assert.deepEqual(rows.map((r) => r.user_id), sorted(c, 1, 2))
  assert.match(String(rows[0]!.title), /^Online meeting at \d{2}:\d{2} \(Asia\/Dubai\)$/)
  assert.equal(rows[0]!.body, 'It starts soon. Open it in Pixan to join.')
  assert.equal(rows[0]!.link, `/m/meetings/meeting?id=${id}`)
  assert.ok(!JSON.stringify(rows).includes('MARKER7f3a'))
})

test('two ticks at once announce once', async () => {
  const c = await ready()
  await move(await create(c), 10)
  let commit!: () => void, selected!: () => void
  const held = new Promise<void>((done) => { commit = done })
  const running = new Promise<void>((done) => { selected = done })
  const first = withTenant(c.id, async (tx) => {
    const result = await tick(tx, c.id)
    selected()
    await held
    return result
  })
  await running
  const second = await run(c)
  commit()
  assert.deepEqual([(await first).reminded, second.reminded], [1, 0])
  assert.equal((await reminders(c)).length, 2)
})

test('cancelled, past and far meetings are not announced', async () => {
  const c = await ready()
  const cancelled = await create(c)
  await move(cancelled, 10)
  await cancelMeeting(c.actor(1), { meetingId: cancelled })
  await move(await create(c), -1)
  await move(await create(c), 20)
  assert.equal((await run(c)).reminded, 0)
  assert.deepEqual(await reminders(c), [])
})

test('a person who left is not told', async () => {
  const c = await ready()
  await move(await create(c, `${c.people[2]!.email} ${c.people[0]!.email}`), 10)
  await owner.query('update users set erased_at = now() where id = $1', [c.people[2]!.id])
  await run(c)
  assert.deepEqual((await reminders(c)).map((r) => r.user_id), sorted(c, 0, 1))
})

test('the link is cleared after 24 hours', async () => {
  const c = await ready()
  const fresh = await create(c), stale = await create(c)
  await move(fresh, -(23 * 60 + 60))
  await move(stale, -(25 * 60 + 60))
  assert.deepEqual(await run(c), { reminded: 0, cleared: 1 })
  const urls = (await owner.query('select id, url from meetings where institution_id = $1', [c.id])).rows
  assert.equal(urls.find((r) => r.id === fresh)!.url, LINK)
  assert.equal(urls.find((r) => r.id === stale)!.url, null)
})

test('without the entitlement the job does nothing', async () => {
  const c = await ready()
  const id = await create(c)
  await move(id, 10)
  await owner.query(`update institution_modules set enabled = false where institution_id = $1 and module_id = 'meetings'`, [c.id])
  assert.deepEqual(await run(c), { reminded: 0, cleared: 0 })
  assert.deepEqual(await reminders(c), [])
})

test('nobody is reminded once the organiser is not staff', async () => {
  const c = await ready()
  await move(await create(c), 10)
  await owner.query(`update users set role = 'parent' where id = $1`, [c.people[1]!.id])
  assert.deepEqual(await run(c), { reminded: 0, cleared: 0 })
  assert.deepEqual(await reminders(c), [])
})

test('a person can press Join while the job is announcing the meeting', async () => {
  const c = await ready()
  const id = await create(c)
  await move(id, 10)
  await withTenant(c.id, async (tx) => {
    assert.equal((await tick(tx, c.id)).reminded, 1)
    // The job's transaction is still open here. A join that has to wait for it never ends.
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      joinMeeting(c.actor(2), { meetingId: id }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Join waited for the reminder job')), 3000) }),
    ]).finally(() => clearTimeout(timer))
  })
})

test('a meeting for 10,000 people is created, announced and cancelled, each of them told', async () => {
  const c = await ready()
  await owner.query(`insert into users (id, institution_id, role, email, name) select gen_random_uuid()::text, $1, 'faculty', 'many' || n || '@' || $2 || '.test', 'Many ' || n from generate_series(1, 10000) n`, [c.id, c.slug])
  const { id } = await createMeeting(c.actor(0), { title: 'Everybody', link: LINK, startsAt: at(400), endsAt: at(460), allStaff: true })
  const told = async (title: string) => (await owner.query('select count(distinct user_id)::int as n, count(*)::int as rows from notifications where institution_id = $1 and title like $2', [c.id, title])).rows[0]
  // The two other members of staff of the college, and the host where the job reminds.
  assert.deepEqual(await told('Online meeting on %'), { n: 10002, rows: 10002 })
  await move(id, 10)
  assert.equal((await run(c)).reminded, 1)
  assert.deepEqual(await told('Online meeting at %'), { n: 10003, rows: 10003 })
  await cancelMeeting(c.actor(0), { meetingId: id })
  assert.deepEqual(await told('Online meeting cancelled%'), { n: 10002, rows: 10002 })
})
