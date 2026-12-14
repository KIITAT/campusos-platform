import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { submitJournal } from '@campusos/module-finance/api'
import { setPreference } from '@campusos/module-notices/api'
import { decide, inbox, setRule, tick } from './api'
import { draftJournal, institution } from './test-support.test'

/** Notifications, deadlines and escalation (P2-01, decisions 538 to 541). */

type College = Awaited<ReturnType<typeof institution>>

const run = (c: College) => withTenant(c.id, (tx) => tick(tx))
const mailOf = async (c: College, who: { id: string }) =>
  (await authDb.execute<{ title: string; body: string; module_id: string; link: string }>(sql`
    select title, body, module_id, link from notifications where institution_id = ${c.id} and user_id = ${who.id} order by created_at`)).rows

const rule = (c: College, extra: Record<string, string> = {}) =>
  setRule(c.admin, { docType: 'journal', minAmount: '0', step1Kind: 'role', step1Approver: 'hod', ...extra })

test('a new request notifies who can decide, once', async () => {
  const c = await institution()
  await rule(c)
  const j = await draftJournal(c, c.clerk)
  const first = await run(c)
  assert.equal(first.notified, 1)
  for (const who of [c.admin, c.admin2, c.hod]) {
    const mail = await mailOf(c, who)
    assert.equal(mail.length, 1)
    assert.deepEqual([mail[0]!.module_id, mail[0]!.title, mail[0]!.body], ['approvals', 'Approval waiting', 'Journal voucher of ₹100.00 waits for your approval (step 1 of 1).'])
    assert.equal(mail[0]!.link, `/m/finance/voucher?id=${j.id}`)
  }
  assert.equal((await mailOf(c, c.clerk)).length, 0)
  assert.equal((await mailOf(c, c.teacher)).length, 0)
  assert.deepEqual(await run(c), { notified: 0, escalated: 0, closed: 0 })
  assert.equal((await mailOf(c, c.hod)).length, 1)
})

test('an overdue step escalates once', async () => {
  const c = await institution()
  await rule(c, { step1SlaHours: '1', step1EscalateTo: 'accounts_staff' })
  await draftJournal(c, c.admin2)
  await run(c)
  assert.equal((await inbox(c.clerk)).length, 0)
  await authDb.execute(sql`update workflow_requests set step_since = now() - interval '2 hours' where institution_id = ${c.id}`)
  const second = await run(c)
  assert.equal(second.escalated, 1)
  const mail = await mailOf(c, c.clerk)
  assert.deepEqual(mail.map((m) => [m.title, m.body]), [['Approval overdue', 'Journal voucher has waited more than 1 hours at step 1 of 1.']])
  assert.equal((await inbox(c.clerk)).length, 1)
  assert.deepEqual(await run(c), { notified: 0, escalated: 0, closed: 0 })
  assert.equal((await mailOf(c, c.clerk)).length, 1)
})

test('the creator hears the outcome, and the note stays out of it', async () => {
  const c = await institution()
  await rule(c)
  await draftJournal(c, c.clerk)
  const one = (await inbox(c.hod))[0]!
  await decide(c.hod, { requestId: one.requestId, step: '1', decision: 'approved' })
  assert.equal((await run(c)).closed, 1)
  assert.deepEqual((await mailOf(c, c.clerk)).map((m) => [m.title, m.body]), [['Approved', 'Journal voucher was approved.']])
  // A refused one.
  const c2 = await institution()
  await rule(c2)
  await draftJournal(c2, c2.clerk)
  const two = (await inbox(c2.hod))[0]!
  await decide(c2.hod, { requestId: two.requestId, step: '1', decision: 'rejected', note: 'wrong account' })
  await run(c2)
  const mail = await mailOf(c2, c2.clerk)
  assert.deepEqual(mail.map((m) => [m.title, m.body]), [['Refused', 'Journal voucher was refused. Open it to see why.']])
  assert.ok(!mail.some((m) => m.body.includes('wrong account') || m.title.includes('wrong account')))
})

test('a person who opted out of the category is left alone; the others are not', async () => {
  const c = await institution()
  await rule(c)
  await setPreference(c.hod, { moduleId: 'approvals', muted: 'on' })
  await draftJournal(c, c.clerk)
  await run(c)
  assert.equal((await mailOf(c, c.hod)).length, 0)
  assert.equal((await mailOf(c, c.admin)).length, 1)
})

test('the creator hears about an approval spent before the first tick', async () => {
  const c = await institution()
  await rule(c)
  const j = await draftJournal(c, c.clerk)
  const waiting = (await inbox(c.hod))[0]!
  await decide(c.hod, { requestId: waiting.requestId, step: 1, decision: 'approved' })
  await submitJournal(c.admin, { journalId: j.id })
  assert.equal((await run(c)).closed, 1)
  assert.deepEqual((await mailOf(c, c.clerk)).map((m) => m.title), ['Approved'])
  assert.equal((await run(c)).closed, 0)
})
