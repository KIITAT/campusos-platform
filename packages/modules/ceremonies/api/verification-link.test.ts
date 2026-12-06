import { test } from 'node:test'
import assert from 'node:assert/strict'
import { certificateVerificationUrl as url } from './verification-link'

/** Where a printed certificate's QR code points (P1-09d, decision 1028). */

const CODE = 'Abc_123-xyzAbc_123-xyzAA'
const school = { slug: 'greenfield', customDomain: null }

test('the tenant subdomain under the configured root, over HTTPS, with the code in the fragment', () => {
  assert.equal(url(school, CODE, 'campusos.example', true), `https://greenfield.campusos.example/verify/certificate#${CODE}`)
  assert.equal(url({ slug: ' Greenfield ', customDomain: null }, CODE, ' CampusOS.Example ', false), `https://greenfield.campusos.example/verify/certificate#${CODE}`)
})

test('localhost, with a port, is for non-production only', () => {
  assert.equal(url(school, CODE, 'localhost:3000', false), `http://greenfield.localhost:3000/verify/certificate#${CODE}`)
  assert.equal(url(school, CODE, 'localhost', false), `http://greenfield.localhost/verify/certificate#${CODE}`)
  assert.equal(url(school, CODE, 'localhost:3000', true), null)
  assert.equal(url(school, CODE, 'localhost:0', false), null)
  assert.equal(url(school, CODE, 'localhost:70000', false), null)
})

test('a saved custom domain is the fallback, and only a usable host prints a link', () => {
  const custom = { slug: 'greenfield', customDomain: 'Erp.Greenfield.Example ' }
  assert.equal(url(custom, CODE, 'localhost:3000', true), `https://erp.greenfield.example/verify/certificate#${CODE}`)
  assert.equal(url(custom, CODE, undefined, true), `https://erp.greenfield.example/verify/certificate#${CODE}`)
  assert.equal(url({ slug: 'www', customDomain: 'erp.greenfield.example' }, CODE, 'campusos.example', true), `https://erp.greenfield.example/verify/certificate#${CODE}`)
  assert.equal(url({ slug: 'www', customDomain: null }, CODE, 'campusos.example', true), null)
  assert.equal(url(school, CODE, undefined, true), null)
})

test('hosts that are not plain DNS names are refused', () => {
  for (const root of ['10.0.0.1', 'campusos', 'campusos.example:8443', 'https://campusos.example', 'campusos.example/x', 'user@campusos.example', 'camp usos.example', '-a.example', `${'a'.repeat(64)}.example`, '[::1]']) {
    assert.equal(url(school, CODE, root, true), null, root)
  }
  for (const customDomain of ['10.0.0.1', 'erp', 'erp.example:8443', 'erp.example/x', 'a..example']) {
    assert.equal(url({ slug: 'www', customDomain }, CODE, undefined, true), null, customDomain)
  }
  assert.equal(url({ slug: 'bad slug', customDomain: null }, CODE, 'campusos.example', true), null)
})

test('a code that is not base64url is not put in a link', () => {
  assert.equal(url(school, 'a b', 'campusos.example', true), null)
  assert.equal(url(school, 'a#b', 'campusos.example', true), null)
  assert.equal(url(school, '', 'campusos.example', true), null)
})
