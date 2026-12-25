import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { at, cleanup, college, ownerClient, refused } from './fixtures.test'
import { cancelMeeting, createMeeting, invite, joinMeeting, listMeetings, meetingView, setSettings, uninvite, updateMeeting } from './api'
import { routes } from './routes'

const LINK = 'https://zoom.us/j/98765432123?pwd=MARKER7f3a'
let owner: Awaited<ReturnType<typeof ownerClient>>
before(async () => { owner = await ownerClient() })
after(async () => { await cleanup(); await owner.end() })

type College = Awaited<ReturnType<typeof college>>
/** 0 administrator, 1 host, 2 invited, 3 not invited. */
async function ready() {
  const c = await college(['institution_admin', 'faculty', 'faculty', 'faculty'])
  await setSettings(c.actor(0), { timeZone: 'UTC' })
  const { id } = await createMeeting(c.actor(1), { title: 'Planning', link: LINK, startsAt: at(120), endsAt: at(180), emails: c.people[2]!.email! })
  return { c, id }
}
const move = (id: string, startMin: number, endMin: number) =>
  owner.query('update meetings set starts_at = now() + make_interval(secs => $2), ends_at = now() + make_interval(secs => $3) where id = $1', [id, startMin * 60, endMin * 60])
const join = (c: College, i: number, meetingId: string) => joinMeeting(c.actor(i), { meetingId })
const opens = async (id: string) => (await owner.query('select user_id, times from meetings_opens where meeting_id = $1', [id])).rows

test('the invited get the link inside the window only', async () => {
  const { c, id } = await ready()
  for (const [start, end, open] of [[16, 60, false], [14, 60, true], [-90, -29, true], [-90, -31, false]] as const) {
    await move(id, start, end)
    if (open) assert.deepEqual(await join(c, 2, id), { provider: 'zoom', url: LINK }, `${start} ${end}`)
    else await assert.rejects(join(c, 2, id), refused(409, 'meeting_not_open'), `${start} ${end}`)
    assert.equal((await meetingView(c.actor(2), id)).canJoin, open)
  }
})

test('the host may test the link early, not after the end', async () => {
  const { c, id } = await ready()
  assert.equal((await join(c, 1, id)).url, LINK)
  await move(id, -90, -31)
  await assert.rejects(join(c, 1, id), refused(409, 'meeting_not_open'))
})

test('a cancelled meeting and a cleared link are refused', async () => {
  const { c, id } = await ready()
  await move(id, 5, 65)
  await owner.query('update meetings set url = null where id = $1', [id])
  await assert.rejects(join(c, 2, id), refused(409, 'meeting_not_open'))
  await owner.query(`update meetings set status = 'cancelled' where id = $1`, [id])
  await assert.rejects(join(c, 2, id), refused(409, 'meeting_cancelled'))
})

test('not invited, removed, another institution and a wrong id get the same refusal', async () => {
  const { c, id } = await ready()
  const other = await ready()
  const bare = await college()
  await move(id, 5, 65)
  const said: string[] = []
  const refusedAlike = (attempt: Promise<unknown>) => assert.rejects(attempt, (e: unknown) => {
    said.push(`${(e as { status: number }).status} ${(e as { code: string }).code} ${(e as Error).message}`)
    return true
  })
  await refusedAlike(join(c, 3, id))
  await refusedAlike(join(c, 0, id))
  await refusedAlike(join(other.c, 2, id))
  await refusedAlike(joinMeeting(bare.actor(1), { meetingId: id }))
  await refusedAlike(join(c, 2, '00000000-0000-4000-8000-000000000000'))
  await refusedAlike(join(c, 2, "' or 1=1 --"))
  await refusedAlike(joinMeeting(c.actor(2), {}))
  const [invitation] = (await owner.query('select id from meetings_invites where meeting_id = $1', [id])).rows
  await uninvite(c.actor(1), { inviteId: invitation!.id })
  await refusedAlike(join(c, 2, id))
  await owner.query('update users set erased_at = now() where id = $1', [c.people[3]!.id])
  await refusedAlike(join(c, 3, id))
  assert.equal(said.length, 9)
  assert.deepEqual([...new Set(said)], ['404 not_found There is no such meeting.'])
  assert.deepEqual(await opens(id), [])
})

test('a colleague who is now a parent does not get the link', async () => {
  const { c, id } = await ready()
  await move(id, 5, 65)
  await owner.query(`update users set role = 'parent' where id = $1`, [c.people[2]!.id])
  await assert.rejects(join(c, 2, id), refused(404, 'not_found'))
})

test('two presses are one row with times 2', async () => {
  const { c, id } = await ready()
  await move(id, 5, 65)
  await join(c, 2, id)
  await join(c, 2, id)
  assert.deepEqual(await opens(id), [{ user_id: c.people[2]!.id, times: 2 }])
  const view = await meetingView(c.actor(1), id)
  assert.deepEqual(view.opens!.map((o) => [o.name, o.times]), [['User 2', 2]])
  assert.ok(!JSON.stringify(view).includes('MARKER7f3a'))
})

test('pressing Join writes no audit row, an administrator of a safeguarded meeting does', async () => {
  const { c, id } = await ready()
  await move(id, 5, 65)
  const audited = async () => (await owner.query(`select action, actor_id from audit_log where institution_id = $1 and action like 'meeting.%join%'`, [c.id])).rows
  await join(c, 2, id)
  assert.deepEqual(await audited(), [])
  await owner.query('update meetings set safeguarded = true where id = $1', [id])
  assert.equal((await join(c, 0, id)).url, LINK)
  assert.deepEqual(await audited(), [{ action: 'meeting.admin-joined', actor_id: c.people[0]!.id }])
  assert.ok(!JSON.stringify((await owner.query('select * from audit_log where institution_id = $1', [c.id])).rows).includes('MARKER7f3a'))
})

test('a stored link to another host is not handed out', async () => {
  const { c, id } = await ready()
  await move(id, 5, 65)
  const [check] = (await owner.query(`select conname, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'public.meetings'::regclass and conname = 'meetings_url_check'`)).rows
  await owner.query(`alter table meetings drop constraint ${check!.conname}`)
  try {
    await owner.query(`update meetings set url = 'https://evil.test/' where id = $1`, [id])
    await assert.rejects(join(c, 2, id), refused(400, 'link_not_allowed'))
  } finally {
    await owner.query('update meetings set url = null where id = $1', [id])
    await owner.query(`alter table meetings add constraint ${check!.conname} ${check!.def}`)
  }
})

const route = (method: string) => routes.find((r) => r.method === method && r.path === '/join')!
const get = (c: College, i: number, id: string) => route('GET').handler(c.actor(i), new Request(`http://inst.test/api/v1/modules/meetings/join?id=${encodeURIComponent(id)}`)) as Promise<Response>
const headers = (r: Response) => Object.fromEntries(r.headers)

test('GET answers 303 with no-store and no-referrer', async () => {
  const { c, id } = await ready()
  await move(id, 5, 65)
  assert.equal(route('GET').raw, true)
  const r = await get(c, 2, id)
  assert.equal(r.status, 303)
  assert.deepEqual(headers(r), { 'cache-control': 'no-store', location: LINK, 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' })
  assert.equal(await r.text(), '')
})

test('a refused GET goes back to our page', async () => {
  const { c, id } = await ready()
  for (const [who, meeting, code] of [[2, id, 'meeting_not_open'], [3, id, 'not_found'], [2, '"><x>', 'not_found']] as const) {
    const r = await get(c, who, meeting)
    assert.equal(r.status, 303)
    assert.equal(r.headers.get('location'), `/m/meetings/meeting?id=${encodeURIComponent(meeting)}&refused=${code}`)
    assert.equal(r.headers.get('cache-control'), 'no-store')
  }
})

test('POST answers the provider and the address, for the app', async () => {
  const { c, id } = await ready()
  await move(id, 5, 65)
  const answer = await route('POST').handler(c.actor(2), new Request('http://inst.test/api/v1/modules/meetings/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ meetingId: id }) }))
  assert.deepEqual(answer, { provider: 'zoom', url: LINK })
})

const setRole = (c: College, i: number, role: string) => owner.query('update users set role = $2 where id = $1', [c.people[i]!.id, role])

test('once the organiser is not staff nobody can join, and the invited see the meeting as cancelled', async () => {
  for (const role of ['parent', 'student', 'pending']) {
    const { c, id } = await ready()
    await move(id, 5, 65)
    await setRole(c, 1, role)
    await assert.rejects(join(c, 2, id), refused(409, 'meeting_cancelled'), role)
    const seen = await meetingView(c.actor(2), id)
    assert.deepEqual([seen.status, seen.canJoin], ['cancelled', false], role)
    assert.deepEqual((await listMeetings(c.actor(2))).map((m) => [m.status, m.canJoin]), [['cancelled', false]], role)
    assert.equal((await get(c, 2, id)).headers.get('location'), `/m/meetings/meeting?id=${id}&refused=meeting_cancelled`)
    // An administrator who is not invited gets nothing new (decision 2775).
    await assert.rejects(meetingView(c.actor(0), id), refused(404, 'not_found'))
    await assert.rejects(cancelMeeting(c.actor(0), { meetingId: id }), refused(404, 'not_found'))
    await assert.rejects(join(c, 0, id), refused(404, 'not_found'))
    assert.deepEqual(await opens(id), [])
  }
})

test('an administrator of a safeguarded meeting cannot join or invite once the organiser left, and can still cancel it', async () => {
  const { c, id } = await ready()
  await owner.query('update meetings set safeguarded = true where id = $1', [id])
  await move(id, 5, 65)
  await setRole(c, 1, 'parent')
  await assert.rejects(join(c, 0, id), refused(409, 'meeting_cancelled'))
  await assert.rejects(invite(c.actor(0), { meetingId: id, emails: c.people[3]!.email! }), refused(409, 'meeting_cancelled'))
  await assert.rejects(updateMeeting(c.actor(0), { meetingId: id, title: 'New' }), refused(409, 'meeting_cancelled'))
  await cancelMeeting(c.actor(0), { meetingId: id })
  assert.deepEqual((await owner.query('select status, url from meetings where id = $1', [id])).rows[0], { status: 'cancelled', url: null })
})
