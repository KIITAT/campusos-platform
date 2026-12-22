import assert from 'node:assert/strict'
import test from 'node:test'
import { fillTemplate } from './pages'

test('a link that comes whole from its row stays an address, and only a path on this host is one (NEW-1730)', () => {
  assert.equal(fillTemplate('{link}', { link: '/m/fees/me?x=1' }), '/m/fees/me?x=1')
  assert.equal(fillTemplate('/m/a?id={id}', { id: 'a/b' }), '/m/a?id=a%2Fb')
  for (const link of ['javascript:alert(1)', '//evil.example', '/\\evil.example', '/\t/evil.example', '/\n/evil.example', 'https://evil.example', '', undefined])
    assert.equal(fillTemplate('{link}', { link }), '', String(link))
})
