import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { exportSubject } from '@campusos/db'
import { at, cleanup, college, ownerClient, refused } from './fixtures.test'
import { cancelMeeting, createMeeting, getSettings, invite, listMeetings, meetingView, setSettings, uninvite, updateMeeting } from './api'

const MARK = 'MARKER7f3a'
const NUMBER = '98765432123'
const LINK = `https://zoom.us/j/${NUMBER}?pwd=${MARK}`
let owner: Awaited<ReturnType<typeof ownerClient>>
before(async () => { owner = await ownerClient() })
after(async () => { await cleanup(); await owner.end() })

/** A college whose administrator has chosen the zone. */
async function ready(zone = 'UTC') {
  const c = await college()
  await setSettings(c.actor(0), { timeZone: zone })
  return c
}
type College = Awaited<ReturnType<typeof college>>
const email = (c: College, i: number) => c.people[i]!.email!
const form = (c: College, extra: Record<string, unknown> = {}) => ({ title: 'Planning', link: LINK, startsAt: at(120), endsAt: at(180), emails: email(c, 2), ...extra })
const count = async (table: string, c: College) => (await owner.query(`select count(*)::int as n from ${table} where institution_id = $1`, [c.id])).rows[0]!.n
const everything = async (c: College) => {
  const rows = []
  for (const table of ['notifications', 'audit_log', 'background_jobs']) rows.push((await owner.query(`select * from ${table} where institution_id = $1`, [c.id])).rows)
  return JSON.stringify(rows)
}

test('a parent and a student cannot create a meeting', async () => {
  const c = await ready()
  for (const i of [3, 4]) await assert.rejects(createMeeting(c.actor(i), form(c)), refused(403, 'forbidden'))
  assert.equal(await count('meetings', c), 0)
})

test('without a time zone nobody can create', async () => {
  const c = await college()
  assert.deepEqual(await getSettings(c.actor(0)), { timeZone: null })
  await assert.rejects(createMeeting(c.actor(1), form(c)), refused(409, 'time_zone_missing'))
})

test('only an administrator chooses the time zone, and only one the database knows', async () => {
  const c = await college()
  await assert.rejects(setSettings(c.actor(1), { timeZone: 'UTC' }), refused(403, 'forbidden'))
  for (const timeZone of ['Mars/Olympus', 'IST', 'utc', 'posix/Asia/Kolkata']) await assert.rejects(setSettings(c.actor(0), { timeZone }), refused(400, 'bad_time_zone'), timeZone)
  await setSettings(c.actor(0), { timeZone: 'Asia/Dubai' })
  assert.deepEqual(await getSettings(c.actor(0)), { timeZone: 'Asia/Dubai' })
})

test("times are read in the institution's zone", async () => {
  const year = new Date().getUTCFullYear() + 1
  for (const [zone, month, utc] of [['Asia/Dubai', '01', '05:00'], ['Europe/London', '07', '08:00']] as const) {
    const c = await ready(zone)
    const day = `${year}-${month}-10`
    // Within 365 days: take this year's day when it is still ahead.
    const near = `${year - 1}-${month}-10` > at(0) ? `${year - 1}-${month}-10` : day
    const made = await createMeeting(c.actor(1), form(c, { startsAt: `${near}T09:00`, endsAt: `${near}T10:00` }))
    const row = (await owner.query('select starts_at from meetings where id = $1', [made.id])).rows[0]!
    assert.equal((row.starts_at as Date).toISOString(), `${near}T${utc}:00.000Z`, zone)
    const seen = await meetingView(c.actor(1), made.id)
    assert.equal(seen.when, `${near} 09:00`)
    assert.equal(seen.zone, zone)
  }
})

test('a time that cannot be is refused as bad_time', async () => {
  const c = await ready()
  const year = new Date().getUTCFullYear()
  for (const times of [
    { startsAt: at(120), endsAt: at(120) }, { startsAt: at(120), endsAt: at(120 + 721) }, { startsAt: at(-20), endsAt: at(40) },
    { startsAt: at(366 * 1440), endsAt: at(366 * 1440 + 60) }, { startsAt: `${year}-02-31T09:00`, endsAt: `${year}-02-31T10:00` },
    { startsAt: `${year}-13-01T09:00`, endsAt: `${year}-13-01T10:00` },
  ]) await assert.rejects(createMeeting(c.actor(1), form(c, times)), refused(400, 'bad_time'), JSON.stringify(times))
  assert.equal(await count('meetings', c), 0)
})

test('a link that is not allowed is refused and nothing is saved', async () => {
  const c = await ready()
  await assert.rejects(createMeeting(c.actor(1), form(c, { link: 'https://evil.test/j/123456789' })), refused(400, 'link_not_allowed'))
  await assert.rejects(createMeeting(c.actor(1), form(c, { link: 'https://zoom.us/s/123456789?zak=x' })), refused(400, 'link_personal'))
  assert.equal(await count('meetings', c), 0)
})

test('an unknown address is named by its place and nothing is saved', async () => {
  const c = await ready()
  await assert.rejects(createMeeting(c.actor(1), form(c, { emails: `${email(c, 2)}\n${email(c, 2)}, nobody@else.test; other@else.test` })), (e: unknown) => {
    assert.ok(refused(400, 'unknown_people')(e))
    assert.equal((e as Error).message, 'No colleague has the address in place 3, 4 of your list. Nothing was saved.')
    return true
  })
  assert.equal(await count('meetings', c), 0)
})

test("a parent's address is answered as unknown, and so is a student's", async () => {
  const c = await ready()
  for (const i of [3, 4]) await assert.rejects(createMeeting(c.actor(1), form(c, { emails: email(c, i) })), refused(400, 'unknown_people'))
})

test('somebody must be invited, and not more than 50 addresses at once', async () => {
  const c = await ready()
  await assert.rejects(createMeeting(c.actor(1), form(c, { emails: undefined })), refused(400, 'nobody_invited'))
  await assert.rejects(createMeeting(c.actor(1), form(c, { emails: email(c, 1) })), refused(400, 'nobody_invited'))
  await assert.rejects(createMeeting(c.actor(1), form(c, { emails: Array.from({ length: 51 }, (_, i) => `p${i}@x.test`).join(' ') })), refused(400, 'too_many_people'))
})

test('only an administrator invites all staff', async () => {
  const c = await ready()
  await assert.rejects(createMeeting(c.actor(1), form(c, { emails: undefined, allStaff: 'true' })), refused(403, 'forbidden'))
  const made = await createMeeting(c.actor(0), form(c, { emails: undefined, allStaff: 'on' }))
  assert.equal((await listMeetings(c.actor(2))).length, 1)
  assert.equal((await listMeetings(c.actor(3))).length, 0)
  const told = (await owner.query('select user_id from notifications where institution_id = $1', [c.id])).rows.map((r) => r.user_id).sort()
  assert.deepEqual(told, [c.people[1]!.id, c.people[2]!.id].sort())
  assert.equal(made.notice, 'Saved. The people you invited have been told.')
  assert.equal(made.next, `/m/meetings/meeting?id=${made.id}`)
})

test('another colleague, and an administrator who is not invited, get not_found for a staff-only meeting', async () => {
  const c = await college(['institution_admin', 'faculty', 'faculty', 'faculty'])
  await setSettings(c.actor(0), { timeZone: 'UTC' })
  const made = await createMeeting(c.actor(1), form(c))
  for (const i of [0, 3]) {
    await assert.rejects(meetingView(c.actor(i), made.id), refused(404, 'not_found'))
    assert.deepEqual(await listMeetings(c.actor(i)), [])
  }
  assert.equal((await meetingView(c.actor(2), made.id)).reason, 'invited')
  assert.equal((await meetingView(c.actor(1), made.id)).reason, 'host')
  await assert.rejects(meetingView(c.actor(1), 'nope'), refused(404, 'not_found'))
})

test("another institution's meeting is not_found", async () => {
  const a = await ready(), b = await ready()
  const made = await createMeeting(a.actor(1), form(a))
  await assert.rejects(meetingView(b.actor(1), made.id), refused(404, 'not_found'))
  await assert.rejects(meetingView((await college()).actor(1), made.id), refused(404, 'not_found'))
})

test('a changed role counts at once', async () => {
  const c = await ready()
  await owner.query(`update users set role = 'parent' where id = $1`, [c.people[1]!.id])
  await assert.rejects(createMeeting(c.actor(1), form(c)), refused(403, 'forbidden'))
})

test('the invited are told once, with our own page and neither title nor link', async () => {
  const c = await ready()
  const made = await createMeeting(c.actor(1), form(c, { title: 'About TITLEMARK' }))
  const rows = (await owner.query('select user_id, title, body, link, module_id from notifications where institution_id = $1', [c.id])).rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.user_id, c.people[2]!.id)
  assert.equal(rows[0]!.module_id, 'meetings')
  assert.equal(rows[0]!.link, `/m/meetings/meeting?id=${made.id}`)
  assert.match(String(rows[0]!.title), /^Online meeting on \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC\)$/)
  assert.equal(rows[0]!.body, 'User 1 invites you. Open it in Pixan to join.')
})

test('a meeting made less than 20 minutes ahead has no reminder', async () => {
  const c = await ready()
  const soon = await createMeeting(c.actor(1), form(c, { startsAt: at(10), endsAt: at(70) }))
  const later = await createMeeting(c.actor(1), form(c))
  const reminded = async (id: string) => (await owner.query('select reminded_at from meetings where id = $1', [id])).rows[0]!.reminded_at
  assert.ok(await reminded(soon.id))
  assert.equal(await reminded(later.id), null)
})

test('creating leaves the link in no read, notification, audit row, job or export', async () => {
  const c = await ready()
  const made = await createMeeting(c.actor(1), form(c))
  const seen = [await getSettings(c.actor(0))] as unknown[]
  for (const i of [1, 2]) {
    seen.push(await listMeetings(c.actor(i)), await meetingView(c.actor(i), made.id), await exportSubject(c.id, c.people[i]!.id))
  }
  const all = JSON.stringify(seen) + (await everything(c))
  assert.ok(all.includes('Planning'), 'the reads do reach the meeting')
  assert.ok(!all.includes(MARK) && !all.includes(NUMBER))
})

/** Every text an error carries: what a log line or an answer could repeat. */
const textOf = (e: unknown): string => (e instanceof Error ? `${e.message}\n${e.stack}\n${JSON.stringify(e)}\n${textOf(e.cause)}` : String(e ?? ''))

test('a database failure while saving does not carry the link in its error', async () => {
  const c = await ready()
  await owner.query(`alter table meetings add constraint meetings_boom check (title <> 'boom') not valid`)
  try {
    await assert.rejects(createMeeting(c.actor(1), form(c, { title: 'boom' })), (e: unknown) => {
      assert.ok(!textOf(e).includes(MARK) && !textOf(e).includes(NUMBER), textOf(e))
      return true
    })
  } finally {
    await owner.query('alter table meetings drop constraint meetings_boom')
  }
})

const stored = async (id: string) => (await owner.query('select title, url, status, reminded_at, starts_at, ends_at from meetings where id = $1', [id])).rows[0]!
const notes = async (c: College) => (await owner.query('select user_id, title, body from notifications where institution_id = $1 order by created_at, user_id', [c.id])).rows
/** Moves a meeting into the past without the API. */
const ended = (id: string) => owner.query(`update meetings set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id = $1`, [id])
const staffOf = async () => {
  const c = await college(['institution_admin', 'faculty', 'faculty', 'faculty'])
  await setSettings(c.actor(0), { timeZone: 'UTC' })
  return c
}

test('only the host changes or cancels a staff-only meeting', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c))
  for (const change of [(i: number) => updateMeeting(c.actor(i), { meetingId: id, title: 'Mine now' }), (i: number) => cancelMeeting(c.actor(i), { meetingId: id }), (i: number) => invite(c.actor(i), { meetingId: id, emails: email(c, 3) })]) {
    await assert.rejects(change(2), refused(403, 'not_host'))
    await assert.rejects(change(3), refused(404, 'not_found'))
    await assert.rejects(change(0), refused(404, 'not_found'))
  }
  assert.equal((await stored(id)).title, 'Planning')
})

test('a change of time or link tells the invited, a change of title does not', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c))
  await updateMeeting(c.actor(1), { meetingId: id, title: 'Budget', note: 'Bring figures', link: '', startsAt: '', endsAt: '' })
  assert.equal((await stored(id)).title, 'Budget')
  assert.equal((await notes(c)).length, 1)
  await updateMeeting(c.actor(1), { meetingId: id, link: 'https://meet.google.com/abc-defg-hij' })
  assert.equal((await stored(id)).url, 'https://meet.google.com/abc-defg-hij')
  await updateMeeting(c.actor(1), { meetingId: id, endsAt: at(200) })
  const told = await notes(c)
  assert.equal(told.length, 3)
  assert.match(String(told[2]!.title), /^Online meeting changed: /)
  assert.equal(told[2]!.body, 'Open it in Pixan to join. An older link no longer counts.')
})

test('a new start is checked and resets the reminder; a running meeting can be extended', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c, { startsAt: at(10), endsAt: at(70) }))
  assert.ok((await stored(id)).reminded_at)
  await updateMeeting(c.actor(1), { meetingId: id, startsAt: at(120), endsAt: at(180) })
  assert.equal((await stored(id)).reminded_at, null)
  await assert.rejects(updateMeeting(c.actor(1), { meetingId: id, startsAt: at(-60) }), refused(400, 'bad_time'))
  await assert.rejects(updateMeeting(c.actor(1), { meetingId: id, endsAt: at(60) }), refused(400, 'bad_time'))
  await owner.query(`update meetings set starts_at = date_trunc('minute', now()) - interval '1 hour', ends_at = date_trunc('minute', now()) + interval '10 minutes' where id = $1`, [id])
  const { s } = (await owner.query(`select to_char(starts_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI') as s from meetings where id = $1`, [id])).rows[0]!
  await updateMeeting(c.actor(1), { meetingId: id, startsAt: s, endsAt: at(90) })
  assert.ok((await stored(id)).ends_at as Date > new Date(Date.now() + 80 * 60_000))
})

test('cancelling removes the link and tells the invited once', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c))
  const first = await cancelMeeting(c.actor(1), { meetingId: id })
  assert.deepEqual(await cancelMeeting(c.actor(1), { meetingId: id }), first)
  const row = await stored(id)
  assert.deepEqual([row.status, row.url], ['cancelled', null])
  const told = (await notes(c)).filter((n) => String(n.title).startsWith('Online meeting cancelled: '))
  assert.equal(told.length, 1)
  assert.equal(told[0]!.body, 'User 1 cancelled it.')
})

test('a cancelled or ended meeting takes no change and no invitation', async () => {
  const c = await staffOf()
  const cancelled = (await createMeeting(c.actor(1), form(c))).id
  await cancelMeeting(c.actor(1), { meetingId: cancelled })
  const past = (await createMeeting(c.actor(1), form(c))).id
  await ended(past)
  for (const [id, code] of [[cancelled, 'meeting_cancelled'], [past, 'meeting_not_open']] as const) {
    const [invited] = (await owner.query('select id from meetings_invites where meeting_id = $1', [id])).rows
    for (const attempt of [() => updateMeeting(c.actor(1), { meetingId: id, link: LINK }), () => invite(c.actor(1), { meetingId: id, emails: email(c, 3) }), () => uninvite(c.actor(1), { inviteId: invited!.id })]) {
      await assert.rejects(attempt, refused(409, code))
    }
  }
  await assert.rejects(cancelMeeting(c.actor(1), { meetingId: past }), refused(409, 'meeting_not_open'))
})

test('invite tells only the new people; uninvite takes the meeting away again', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c))
  await invite(c.actor(1), { meetingId: id, emails: `${email(c, 2)} ${email(c, 3)}` })
  assert.deepEqual((await notes(c)).map((n) => n.user_id), [c.people[2]!.id, c.people[3]!.id])
  const view = await meetingView(c.actor(1), id)
  assert.deepEqual(view.invites!.map((i) => i.who).sort(), [email(c, 2), email(c, 3)])
  assert.equal((await meetingView(c.actor(2), id)).invites, undefined)
  const gone = view.invites!.find((i) => i.who === email(c, 3))!.id
  await assert.rejects(uninvite(c.actor(2), { inviteId: gone }), refused(403, 'not_host'))
  assert.deepEqual(await uninvite(c.actor(1), { inviteId: gone }), { notice: 'Removed. If this person already opened the link, change the link as well.' })
  await assert.rejects(meetingView(c.actor(3), id), refused(404, 'not_found'))
  await assert.rejects(uninvite(c.actor(1), { inviteId: gone }), refused(404, 'not_found'))
})

test('two invitations at once cannot pass the limit of 200', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c))
  await owner.query(`with p as (insert into users (id, institution_id, email, role, name)
      select gen_random_uuid()::text, $1, 'bulk' || n || '@' || $2, 'faculty', 'Bulk' from generate_series(1, 198) n returning id)
    insert into meetings_invites (institution_id, meeting_id, kind, user_id, added_by) select $1, $3, 'user', id, $4 from p`, [c.id, `${c.slug}.test`, id, c.people[1]!.id])
  // The 200th invitation is written and not yet committed: a second one must wait for it, not count past it.
  const other = await ownerClient()
  try {
    await other.query('begin')
    await other.query(`insert into meetings_invites (institution_id, meeting_id, kind, user_id, added_by) values ($1, $2, 'user', $3, $4)`, [c.id, id, c.people[3]!.id, c.people[1]!.id])
    const attempt = assert.rejects(invite(c.actor(1), { meetingId: id, emails: email(c, 0) }), refused(400, 'too_many_people'))
    await new Promise((done) => setTimeout(done, 400))
    await other.query('commit')
    await attempt
  } finally {
    await other.end()
  }
})

test('a change is logged by field name, never with a title or a link', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c))
  await updateMeeting(c.actor(1), { meetingId: id, title: 'TITLEMARK', link: `${LINK}x` })
  const [row] = (await owner.query(`select detail from audit_log where institution_id = $1 and action = 'meeting.changed'`, [c.id])).rows
  assert.deepEqual(row!.detail, { fields: ['title'], linkReplaced: true })
})

test('change, invite and cancel leave the link in no read, notification, audit row, job or export', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c))
  const second = (await createMeeting(c.actor(1), form(c))).id
  const answers: unknown[] = [
    await updateMeeting(c.actor(1), { meetingId: id, link: `https://zoom.us/j/${NUMBER}?pwd=${MARK}-new`, startsAt: at(130) }),
    await invite(c.actor(1), { meetingId: id, emails: email(c, 3) }),
    await cancelMeeting(c.actor(1), { meetingId: second }),
  ]
  for (const i of [1, 2, 3]) answers.push(await listMeetings(c.actor(i)), await meetingView(c.actor(i), id), await exportSubject(c.id, c.people[i]!.id))
  const all = JSON.stringify(answers) + (await everything(c))
  assert.ok(!all.includes(MARK) && !all.includes(NUMBER))
})

test('a database failure while replacing the link does not carry it in its error', async () => {
  const c = await staffOf()
  const { id } = await createMeeting(c.actor(1), form(c))
  await owner.query(`alter table meetings add constraint meetings_boom check (title <> 'boom') not valid`)
  try {
    await assert.rejects(updateMeeting(c.actor(1), { meetingId: id, title: 'boom', link: `${LINK}z` }), (e: unknown) => {
      assert.ok(!textOf(e).includes(MARK) && !textOf(e).includes(NUMBER), textOf(e))
      return true
    })
  } finally {
    await owner.query('alter table meetings drop constraint meetings_boom')
  }
})

test('the e-mail copy of a notice carries no link', async () => {
  const c = await ready()
  const before = process.env.CAMPUSOS_NOTIFICATION_EMAIL
  process.env.CAMPUSOS_NOTIFICATION_EMAIL = '1'
  try {
    const { id } = await createMeeting(c.actor(1), form(c))
    await cancelMeeting(c.actor(1), { meetingId: id })
    // The job names only the notice; the worker writes the mail from that row.
    const mails = (await owner.query(`select j.payload, n.title, n.body, n.link from background_jobs j join notifications n on n.id = (j.payload->>'notificationId')::uuid
      where j.institution_id = $1 and j.kind = 'notices.email'`, [c.id])).rows
    assert.equal(mails.length, 2)
    assert.ok(mails.every((m) => Object.keys(m.payload as object).join() === 'notificationId'))
    assert.ok(!JSON.stringify(mails).includes(MARK) && !JSON.stringify(mails).includes(NUMBER))
  } finally {
    if (before === undefined) delete process.env.CAMPUSOS_NOTIFICATION_EMAIL
    else process.env.CAMPUSOS_NOTIFICATION_EMAIL = before
  }
})

const ADDRESSES = [
  'https://zoom.us/j/123456789?pwd=x', 'zoom.us/j/123456789', 'HTTPS://US02WEB.ZOOM.US/J/123456789', 'us02web.zoom.us/s/123456789',
  'zoom.us/my/asha', 'zoom.us:443/j/123456789', 'https://%7Aoom.us/j/123456789', 'zoom.us\\j\\123456789', 'www.zoom.us%2Fj%2F123456789',
  'zoom\u00ad.us/j/123456789', 'ｚｏｏｍ．ｕｓ／j／123456789', 'Meet.Google.com/abc-defg-hij', 'meet.google.com/lookup/abc',
  'teams.microsoft.com/l/meetup-join/19%3ameeting_AbC%40thread.v2/0', 'TEAMS.MICROSOFT.COM/meet/123456789012?p=Abc',
  'Asha is inviting you.\nJoin Zoom Meeting\nhttps://us02web.zoom.us/j/123456789?pwd=x\nMeeting ID: 123 456 789',
]
const elsewhere = (e: unknown) => {
  assert.ok(refused(400, 'link_in_text')(e), String((e as Error).message))
  assert.equal((e as Error).message, 'Put the link in the link field, not here.')
  return true
}

test('an address of a provider in the title or the note is refused, on create and on change', async () => {
  const c = await ready()
  const made = await createMeeting(c.actor(1), form(c, { note: 'Bring the plan' }))
  const before = (await owner.query('select title, note from meetings where id = $1', [made.id])).rows[0]
  for (const address of ADDRESSES) {
    const text = `Join ${address}`.slice(0, 140)
    for (const field of ['title', 'note'] as const) {
      await assert.rejects(createMeeting(c.actor(1), form(c, { [field]: text })), elsewhere, `create ${field} ${address}`)
      await assert.rejects(updateMeeting(c.actor(1), { meetingId: made.id, [field]: text }), elsewhere, `change ${field} ${address}`)
    }
  }
  assert.equal(await count('meetings', c), 1)
  assert.deepEqual((await owner.query('select title, note from meetings where id = $1', [made.id])).rows[0], before)
})

test('a title or note that only names a provider is allowed', async () => {
  const c = await ready()
  for (const text of ['Zoom call at 5, 100% sure', 'We use zoom.us. Bring notes', 'Teams or meet.google.com, we will see', 'Google Meet / Zoom', 'evilzoom.us/j/1 is not ours']) {
    const made = await createMeeting(c.actor(1), form(c, { title: text, note: text }))
    assert.equal((await meetingView(c.actor(1), made.id)).note, text)
  }
})

test('a start before 1900 is refused as bad_time, on create and on change', async () => {
  const c = await ready()
  const made = await createMeeting(c.actor(1), form(c))
  for (const startsAt of ['0000-01-01T09:00', '1899-12-31T09:00']) {
    const times = { startsAt, endsAt: startsAt.replace('09:00', '10:00') }
    await assert.rejects(createMeeting(c.actor(1), form(c, times)), refused(400, 'bad_time'), startsAt)
    await assert.rejects(updateMeeting(c.actor(1), { meetingId: made.id, ...times }), refused(400, 'bad_time'), startsAt)
    await assert.rejects(updateMeeting(c.actor(1), { meetingId: made.id, endsAt: times.endsAt }), refused(400, 'bad_time'), startsAt)
  }
})
