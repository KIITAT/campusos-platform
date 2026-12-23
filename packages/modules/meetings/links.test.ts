import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holdsAddress, parseMeetingLink } from './api/links'

const ok = (provider: string, url: string) => ({ provider, url })
const refused = { problem: 'link_not_allowed' }
const personal = { problem: 'link_personal' }
const check = (raw: string, want: object) => assert.deepEqual(parseMeetingLink(raw), want, raw)

test('a Zoom invitation keeps only its passcode', () => {
  check('https://us02web.zoom.us/j/12345678901?pwd=AbC.1&uname=x#success', ok('zoom', 'https://us02web.zoom.us/j/12345678901?pwd=AbC.1'))
})

test("a school's own Zoom address is accepted", () => {
  check('  https://school.zoom.us/j/123456789/ ', ok('zoom', 'https://school.zoom.us/j/123456789'))
})

test('a Meet link loses its query', () => {
  check('https://meet.google.com/abc-defg-hij?authuser=2&hs=1', ok('google_meet', 'https://meet.google.com/abc-defg-hij'))
})

test('both Teams forms are accepted', () => {
  const context = '%7b%22Tid%22%3a%22a1%22%7d'
  const got = parseMeetingLink(`https://teams.microsoft.com/l/meetup-join/19%3ameeting_AbC%40thread.v2/0?context=${context}&anon=true`)
  assert.ok('url' in got)
  assert.equal(got.provider, 'teams')
  const url = new URL(got.url)
  assert.equal(url.pathname, '/l/meetup-join/19%3ameeting_AbC%40thread.v2/0')
  assert.deepEqual([...url.searchParams], [['context', '{"Tid":"a1"}']])
  check('https://teams.microsoft.com/meet/123456789012?p=Abc&x=1', ok('teams', 'https://teams.microsoft.com/meet/123456789012?p=Abc'))
})

test("a host's or registrant's Zoom link is refused as personal", () => {
  for (const raw of ['https://zoom.us/s/123456789?zak=z', 'https://zoom.us/j/123456789?tk=z', 'https://zoom.us/j/../s/123456789', 'https://zoom.us/j/123456789?zak=z']) check(raw, personal)
})

test('look-alike hosts and tricks are refused', () => {
  for (const raw of [
    'https://zoom.us.evil.test/j/123456789', 'https://evilzoom.us/j/123456789', 'https://zоom.us/j/123456789', 'https://zoom.us./j/123456789',
    'http://zoom.us/j/123456789', 'https://zoom.us:8443/j/123456789', 'https://a@zoom.us/j/123456789', 'https://zoom.us\\@evil.test/j/123456789',
    'javascript:alert(1)', `https://zoom.us/j/123456789?pwd=${'a'.repeat(2001)}`.slice(0, 2001), 'https://zoom.us/j/123\n456789', '',
  ]) check(raw, refused)
})

test('personal rooms are refused', () => {
  for (const raw of ['https://zoom.us/my/teacher', 'https://meet.google.com/lookup/abc']) check(raw, refused)
})

test('a link that grows past 2,000 characters is refused', () => {
  const raw = `https://zoom.us/j/123456789?pwd=${'!'.repeat(1900)}`
  assert.ok(raw.length < 2000)
  check(raw, refused)
})

test('a Zoom address with a label the table cannot hold is refused', () => {
  for (const raw of ['https://a_b.zoom.us/j/123456789', 'https://.zoom.us/j/123456789', 'https://a,b.zoom.us/j/123456789', 'https://a..zoom.us/j/123456789']) check(raw, refused)
})

test('every address the link check accepts is also found inside a text', () => {
  for (const raw of [
    'https://zoom.us/j/123456789', 'https://US02WEB.ZOOM.US:443/j/123456789', 'https://@zoom.us/j/123456789', 'https://%7Aoom.us/j/123456789',
    'https://zoom%2Eus/j/123456789', 'https://zoom%E3%80%82us/j/123456789', 'https://%EF%BD%9Aoom.us/j/123456789', 'https://zo%C2%ADom.us/j/123456789',
    'https://zoom.us%2Fj/123456789', 'https://meet%E3%80%82google%E3%80%82com/abc-defg-hij', 'https://teams.microsoft%EF%BC%8Ecom/meet/123456789012',
  ]) {
    if ('problem' in parseMeetingLink(raw)) continue
    assert.ok(holdsAddress(`Join ${raw} today, 100% sure`), raw)
  }
})
