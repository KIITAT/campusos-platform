import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { at, cleanup, college, ownerClient } from './fixtures.test'
import { cancelMeeting, createMeeting, joinMeeting, setSettings } from './api'
import { pages } from './pages'
import { manifest } from './manifest'

const MARK = 'MARKER7f3a'
const NUMBER = '98765432123'
let owner: Awaited<ReturnType<typeof ownerClient>>
before(async () => { owner = await ownerClient() })
after(async () => { await cleanup(); await owner.end() })

type College = Awaited<ReturnType<typeof college>>
async function render(c: College, i: number, path: string, query = '') {
  const page = pages.find((p) => p.path === path)!
  const data = await page.load(c.actor(i), new Request(`http://inst.test/m/meetings${path}${query}`))
  return JSON.stringify([data, page.sections(data)])
}
async function ready() {
  const c = await college(['institution_admin', 'faculty', 'faculty', 'faculty'])
  await setSettings(c.actor(0), { timeZone: 'UTC' })
  const { id } = await createMeeting(c.actor(1), { title: 'Planning', link: `https://zoom.us/j/${NUMBER}?pwd=${MARK}`, startsAt: at(120), endsAt: at(180), emails: c.people[2]!.email! })
  return { c, id }
}

test('the menu names the two pages', () => {
  assert.deepEqual(manifest.navEntries.map((n) => [n.label, n.href]), [['Meetings', '/m/meetings'], ['Meeting settings', '/m/meetings/settings']])
  assert.deepEqual(pages.map((p) => p.path), ['/', '/meeting', '/settings'])
})

test("no page's data or sections carry the link", async () => {
  const { c, id } = await ready()
  await joinMeeting(c.actor(1), { meetingId: id })
  const seen = []
  for (const i of [0, 1, 2, 3]) seen.push(await render(c, i, '/'), await render(c, i, '/meeting', `?id=${id}`))
  seen.push(await render(c, 0, '/settings'))
  const all = seen.join('')
  assert.ok(all.includes('Planning'), 'the pages do reach the meeting')
  assert.ok(!all.includes(MARK) && !all.includes(NUMBER))
})

test('the invited see Join only while it is open; the host also sees the controls', async () => {
  const { c, id } = await ready()
  const join = `/api/v1/modules/meetings/join?id=${id}`
  const host = await render(c, 1, '/meeting', `?id=${id}`)
  const invitee = await render(c, 2, '/meeting', `?id=${id}`)
  assert.ok(host.includes(join) && host.includes('Cancel this meeting') && host.includes('It does not show who was in the meeting.'))
  assert.ok(!invitee.includes(join) && !invitee.includes('Cancel this meeting'))
  assert.ok(invitee.includes('You can join from 15 minutes before the start until 30 minutes after the end.'))
  assert.ok(invitee.includes('Anyone who has the link can try to use it. Keep the waiting room on in Zoom and let in only people you know.'))
  assert.ok(invitee.includes('In the Pixan phone app, Join needs the newest version.'))
  await owner.query(`update meetings set starts_at = now() + interval '5 minutes', ends_at = now() + interval '1 hour' where id = $1`, [id])
  assert.ok((await render(c, 2, '/meeting', `?id=${id}`)).includes(join))
  await cancelMeeting(c.actor(1), { meetingId: id })
  const cancelled = await render(c, 1, '/meeting', `?id=${id}`)
  assert.ok(cancelled.includes('This meeting was cancelled.') && !cancelled.includes(join) && !cancelled.includes('Cancel this meeting'))
})

test('a refused code is shown as its fixed text and an unknown one is not shown', async () => {
  const { c, id } = await ready()
  assert.ok((await render(c, 2, '/meeting', `?id=${id}&refused=meeting_cancelled`)).includes('This meeting was cancelled.'))
  const unknown = await render(c, 2, '/meeting', `?id=${id}&refused=<script>oops`)
  assert.ok(!unknown.includes('oops'))
  for (const code of ['constructor', '__proto__', 'toString']) assert.ok(!(await render(c, 2, '/meeting', `?id=${id}&refused=${code}`)).includes('function'), code)
  const nobody = await render(c, 3, '/meeting', `?id=${id}&refused=not_found`)
  assert.ok(nobody.includes('There is no such meeting.') && !nobody.includes('Planning'))
})

test('without a time zone the list page warns, and only an administrator is sent to the settings', async () => {
  const c = await college()
  const admin = await render(c, 0, '/')
  const staff = await render(c, 1, '/')
  assert.ok(admin.includes('/m/meetings/settings') && !staff.includes('/m/meetings/settings'))
  assert.ok(staff.includes('An administrator must first choose the time zone under Meetings, Settings.') && !staff.includes('New meeting'))
})

test('Asia/Kolkata, Asia/Dubai and UTC are offered and can be saved', async () => {
  const c = await college()
  const settings = await render(c, 0, '/settings')
  for (const timeZone of ['Asia/Kolkata', 'Asia/Dubai', 'UTC']) {
    assert.ok(settings.includes(`"value":"${timeZone}"`), timeZone)
    await setSettings(c.actor(0), { timeZone })
  }
})
