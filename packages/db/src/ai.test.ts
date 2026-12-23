import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { like, sql } from 'drizzle-orm'
import { agentState, AiError, closeAiPool, digestOf, publishAiPool, setAgent, withAi } from './ai'
import { authDb, withTenant } from './client'
import { auditLog } from './audit'
import { institutions, users } from './schema'
import type { WfActor } from './workflow'

const PREFIX = 'aipool'
const AGENT = 'test_agent'
const aiUrl = process.env.AI_DATABASE_URL ?? (() => {
  const u = new URL(process.env.DATABASE_URL!)
  u.username = 'campusos_ai'
  u.password = 'campusos_ai'
  return u.href
})()

let n = 0
interface Fixture { id: string; admin: WfActor; clerk: WfActor }
async function fixture(): Promise<Fixture> {
  const [i] = await authDb.insert(institutions).values({ slug: `${PREFIX}-${++n}`, name: `ai ${n}`, allowedEmailDomains: [] }).returning({ id: institutions.id })
  const make = async (name: string, role: 'institution_admin' | 'accounts_staff'): Promise<WfActor> => {
    const email = `${name}@${PREFIX}${n}.test`
    const [u] = await authDb.insert(users).values({ email, institutionId: i!.id, role, name }).returning({ id: users.id })
    return { id: u!.id, email, role }
  }
  return { id: i!.id, admin: await make('admin', 'institution_admin'), clerk: await make('clerk', 'accounts_staff') }
}
const codeIs = (code: string) => (e: unknown) => e instanceof AiError && e.code === code

before(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${PREFIX}-%`))
  publishAiPool(aiUrl)
})
after(async () => {
  await closeAiPool()
  await authDb.delete(institutions).where(like(institutions.slug, `${PREFIX}-%`))
})

test('without a pool the feature says it is not set up', async () => {
  const f = await fixture()
  await closeAiPool()
  try {
    await assert.rejects(withAi(f.id, async () => 1), codeIs('ai_not_set_up'))
  } finally {
    publishAiPool(aiUrl)
  }
})

test('withAi runs as the assistant\'s login in one institution', async () => {
  const [a, b] = [await fixture(), await fixture()]
  for (const f of [a, b]) {
    const [r] = (await withAi(f.id, (ai) => ai.execute(sql`select current_user as who, current_setting('app.institution_id') as i`))).rows
    assert.deepEqual(r, { who: 'campusos_ai', i: f.id })
  }
})

test('the switch is off until an administrator turns it on', async () => {
  const f = await fixture()
  const state = () => withTenant(f.id, (tx) => agentState(tx, AGENT))
  assert.deepEqual(await state(), { ready: true, enabled: false, updatedBy: null })
  await assert.rejects(setAgent(f.id, f.clerk, { agent: AGENT, enabled: true }), codeIs('forbidden'))
  await setAgent(f.id, f.admin, { agent: AGENT, enabled: true })
  assert.deepEqual(await state(), { ready: true, enabled: true, updatedBy: f.admin.id })
  const rows = await authDb.select({ action: auditLog.action, by: auditLog.actorId }).from(auditLog).where(sql`${auditLog.institutionId} = ${f.id}::uuid`)
  assert.deepEqual(rows, [{ action: 'ai.switched_on', by: f.admin.id }])
})

test('a login that lost its rights reads as not set up', async () => {
  const undo = new Error('undo')
  await assert.rejects(authDb.transaction(async (tx) => {
    await tx.execute(sql`revoke insert on ai_proposals from campusos_ai`)
    assert.equal((await agentState(tx, AGENT)).ready, false)
    throw undo
  }), (e) => e === undo)
})

test('the digest ignores key order and nothing else', () => {
  assert.equal(digestOf({ a: 1, b: [2, 3] }), digestOf({ b: [2, 3], a: 1 }))
  assert.notEqual(digestOf([2, 3]), digestOf([3, 2]))
  assert.match(digestOf(null), /^[0-9a-f]{64}$/)
})
