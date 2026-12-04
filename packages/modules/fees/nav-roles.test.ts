import { test } from 'node:test'
import assert from 'node:assert/strict'
import { manifest } from './manifest'
import { pages } from './pages'

test('a nav entry is shown only to roles the page behind it admits (demo crawler: Aid redirected the fees officer)', () => {
  for (const nav of manifest.navEntries ?? []) {
    const path = nav.href.replace('/m/fees', '').split('?')[0] || '/'
    const page = pages.find((p) => p.path === path)
    if (!page) continue
    for (const role of nav.roles ?? []) assert.ok(page.roles.includes(role), `${nav.label}: ${role} sees it but ${page.path} refuses`)
  }
})
