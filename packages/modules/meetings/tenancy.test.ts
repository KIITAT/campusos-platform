import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { at, cleanup, college, ownerClient, refused } from './fixtures.test'
import { createMeeting, setSettings } from './api'
import { routes } from './routes'

const LINK = 'https://zoom.us/j/98765432123?pwd=MARKER7f3a'
let owner: Awaited<ReturnType<typeof ownerClient>>
before(async () => { owner = await ownerClient() })
after(async () => { await cleanup(); await owner.end() })

type College = Awaited<ReturnType<typeof college>>
/** A call through the route table, as the host makes it once the role and the module are checked. */
function call(c: College, i: number, method: 'GET' | 'POST', path: string, input: Record<string, unknown> = {}) {
  const url = new URL(`http://inst.test/api/v1/modules/meetings${path}`)
  if (method === 'GET') for (const [k, v] of Object.entries(input)) url.searchParams.set(k, String(v))
  const init = method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) } : { method }
  return Promise.resolve(routes.find((r) => r.method === method && r.path === path)!.handler(c.actor(i), new Request(url, init)))
}

/**
 * Both meetings below are ones that the other institution's people would be allowed into by the meeting's own
 * rules: an invitation of all staff, and a meeting with children for an administrator. Only the separation of
 * institutions stands between them.
 */
test("another institution's staff and administrator get nothing through any route", async () => {
  const a = await college(), b = await college()
  for (const c of [a, b]) await setSettings(c.actor(0), { timeZone: 'UTC' })
  const { id } = await createMeeting(a.actor(0), { title: 'Theirs', link: LINK, startsAt: at(5), endsAt: at(65), allStaff: true })
  await owner.query('update meetings set safeguarded = true where id = $1', [id])
  const inviteId = (await owner.query('select id from meetings_invites where meeting_id = $1', [id])).rows[0]!.id as string
  const state = async () => (await owner.query(`select m.title, m.status, m.url, (select count(*)::int from meetings_invites where meeting_id = m.id) as invites,
    (select count(*)::int from meetings_opens where meeting_id = m.id) as opens from meetings m where m.id = $1`, [id])).rows[0]
  const untouched = await state()
  const gone = refused(404, 'not_found')
  for (const i of [0, 1]) {
    assert.deepEqual(await call(b, i, 'GET', '/meetings'), [])
    await assert.rejects(call(b, i, 'GET', '/meeting', { id }), gone)
    await assert.rejects(call(b, i, 'POST', '/join', { meetingId: id }), gone)
    const redirect = await call(b, i, 'GET', '/join', { id }) as Response
    assert.equal(redirect.headers.get('location'), `/m/meetings/meeting?id=${id}&refused=not_found`)
    await assert.rejects(call(b, i, 'POST', '/meetings/update', { meetingId: id, title: 'Mine now' }), gone)
    await assert.rejects(call(b, i, 'POST', '/meetings/cancel', { meetingId: id }), gone)
    await assert.rejects(call(b, i, 'POST', '/invite', { meetingId: id, emails: b.people[2]!.email }), gone)
    await assert.rejects(call(b, i, 'POST', '/uninvite', { inviteId }), gone)
  }
  assert.deepEqual(await state(), untouched)
  // The control: the same calls work inside the institution.
  assert.deepEqual(await call(a, 1, 'POST', '/join', { meetingId: id }), { provider: 'zoom', url: LINK })
})
