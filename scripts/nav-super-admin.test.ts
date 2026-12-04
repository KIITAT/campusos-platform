/**
 * NEW-389: a module that lets super_admin in (rolesWithAccess) must show it in
 * the nav; otherwise the super admin's menu and workspace grid hide the module.
 *
 *   node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/nav-super-admin.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const directory = resolve(import.meta.dirname, '../packages/modules')

test('every module that admits super_admin shows it in the nav', async () => {
  const hidden: string[] = []
  for (const id of readdirSync(directory)) {
    if (!existsSync(join(directory, id, 'manifest.ts'))) continue
    const { manifest } = await import(pathToFileURL(join(directory, id, 'manifest.ts')).href)
    const nav = manifest.navEntries ?? []
    if (!manifest.rolesWithAccess?.includes('super_admin') || nav.length === 0) continue
    if (!nav.some((n: { roles?: string[] }) => n.roles?.includes('super_admin'))) hidden.push(id)
  }
  assert.deepEqual(hidden, [], 'rolesWithAccess has super_admin but no nav entry does')
})
