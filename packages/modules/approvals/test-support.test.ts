import { after } from 'node:test'
import { randomUUID } from 'node:crypto'
import { inArray } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { accountFor, loadIndiaPreset, saveJournal } from '@campusos/module-finance/api'
import type { Actor } from './api/core'

const created: string[] = []
after(async () => {
  if (created.length) await authDb.delete(institutions).where(inArray(institutions.id, created))
})

/** An institution with the people an approval needs, and finance's books loaded. */
export async function institution() {
  const tag = 'approvals-test-' + randomUUID()
  const [i] = await authDb.insert(institutions).values({ name: 'Approvals College', slug: tag }).returning()
  created.push(i!.id)
  const roles = ['institution_admin', 'institution_admin', 'hod', 'accounts_staff', 'faculty', 'student'] as const
  const names = ['admin', 'admin2', 'hod', 'clerk', 'teacher', 'student'] as const
  const people = await authDb
    .insert(users)
    .values(roles.map((role, at) => ({ role, institutionId: i!.id, email: `${names[at]}@${tag}.test`, name: names[at] })))
    .returning()
  const actor = (at: number): Actor => ({ id: people[at]!.id, role: roles[at]!, institutionId: i!.id, email: people[at]!.email })
  const c = { id: i!.id, admin: actor(0), admin2: actor(1), hod: actor(2), clerk: actor(3), teacher: actor(4), student: actor(5) }
  await loadIndiaPreset(c.admin)
  return c
}

/** A journal draft made by `by`, worth ₹100: what a rule on journals sees. */
export async function draftJournal(c: Awaited<ReturnType<typeof institution>>, by: Actor) {
  const [bank, charges] = await withTenant(c.id, async (tx) => [await accountFor(tx, c.id, 'bank'), await accountFor(tx, c.id, 'bank_charges')])
  return (await saveJournal(by, {
    memo: 'Bank charges',
    postingDate: '2026-10-01',
    lines: [{ accountId: charges, debit: '100' }, { accountId: bank, credit: '100' }],
  })) as { id: string }
}
