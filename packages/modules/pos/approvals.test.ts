import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { menu, order, pos, sell, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code

async function ready(over: Record<string, unknown> = {}) {
  const o = await pos(over)
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const ord = await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }])
  return { o, m, ord }
}
const approve = async (o: Awaited<ReturnType<typeof pos>>, id: string) => api.decideApproval(o.managerA, { approvalId: id, decision: 'approve' })

test('with threshold 0 every discount needs an approval', async () => {
  const { o, ord } = await ready()
  await assert.rejects(api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 1000 }), (e) => code(e) === 'approval_needed')
  const req = (await api.requestApproval(o.cashierA, { kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 1000 })) as { approvalId: string; needed: boolean }
  assert.equal(req.needed, true)
  await approve(o, req.approvalId)
  await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 1000, approvalId: req.approvalId })
  assert.equal((await api.getOrder(o.cashierA, ord.id)).order.discountBp, 1000)
})

test('the requester cannot approve their own request', async () => {
  const { o, ord } = await ready()
  const req = (await api.requestApproval(o.managerA, { kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 500 })) as { approvalId: string }
  await assert.rejects(api.decideApproval(o.managerA, { approvalId: req.approvalId, decision: 'approve' }), (e) => code(e) === 'same_person')
  await assert.rejects(authDb.execute(sql`update pos_approvals set status = 'approved', decided_by = requested_by, decided_at = now() where id = ${req.approvalId}`), (e) => /check/i.test(String((e as { cause?: { message?: string } }).cause?.message)))
})

test('a cashier cannot approve', async () => {
  const { o, ord } = await ready()
  const req = (await api.requestApproval(o.cashierA, { kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 500 })) as { approvalId: string }
  await assert.rejects(api.decideApproval(o.cashierB, { approvalId: req.approvalId, decision: 'approve' }), (e) => code(e) === 'not_manager')
})

test('approval reasons and decision notes cannot contain card numbers', async () => {
  const { o, ord } = await ready()
  const request = { kind: 'discount', targetId: ord.id, discountBp: 500 }
  await assert.rejects(api.requestApproval(o.cashierA, { ...request, reason: 'Card 4111-1111-1111-1111 on slip' }),
    (e) => code(e) === 'reference_looks_like_card')
  const { approvalId } = await api.requestApproval(o.cashierA, { ...request, reason: 'regular guest' }) as { approvalId: string }
  await assert.rejects(api.decideApproval(o.managerA, { approvalId, decision: 'approve', note: 'Card 5500_0000_0000_0004 on slip' }),
    (e) => code(e) === 'reference_looks_like_card')
  await approve(o, approvalId)
})

test('an approval is single use', async () => {
  const { o, ord } = await ready()
  const req = (await api.requestApproval(o.cashierA, { kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 500 })) as { approvalId: string }
  await approve(o, req.approvalId)
  const r = (await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 500, approvalId: req.approvalId })) as { version: number }
  await assert.rejects(api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: r.version, discountBp: 500, approvalId: req.approvalId }), (e) => code(e) === 'approval_expired')
})

test('the database preserves approval decisions and requires a pending request first', async () => {
  const { o, ord } = await ready()
  const request = () => api.requestApproval(o.cashierA, { kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 500 }) as Promise<{ approvalId: string }>
  const { approvalId } = await request()
  await approve(o, approvalId)
  await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 500, approvalId })

  const update = (statement: ReturnType<typeof sql>) => withTenant(o.id, (tx) => tx.execute(statement))
  const check = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code === '23514'
  await assert.rejects(update(sql`update pos_approvals set decided_by = ${o.managerB.id} where id = ${approvalId}`), check)
  await assert.rejects(update(sql`update pos_approvals set status = 'approved', used_at = null where id = ${approvalId}`), check)
  assert.deepEqual((await update(sql`select status, decided_by from pos_approvals where id = ${approvalId}`)).rows,
    [{ status: 'used', decided_by: o.managerA.id }])

  const rejected = await request()
  await api.decideApproval(o.managerA, { approvalId: rejected.approvalId, decision: 'reject', note: 'discount declined' })
  await assert.rejects(update(sql`update pos_approvals set status = 'approved' where id = ${rejected.approvalId}`), check)
  await assert.rejects(update(sql`insert into pos_approvals (institution_id, outlet_id, kind, target_id, binding, binding_hash,
    amount_paise, reason, requested_by, status, decided_by, decided_at)
    select institution_id, outlet_id, kind, target_id, binding, binding_hash, amount_paise, reason, requested_by,
      'approved', decided_by, decided_at from pos_approvals where id = ${approvalId}`), check)
})

test('an approval for 10 percent cannot be used for 20 percent', async () => {
  const { o, ord } = await ready()
  const req = (await api.requestApproval(o.cashierA, { kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 1000 })) as { approvalId: string }
  await approve(o, req.approvalId)
  await assert.rejects(api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 2000, approvalId: req.approvalId }), (e) => code(e) === 'approval_expired')
})

test('a discount approval caps the amount at application and at issue', async () => {
  const { o, m, ord } = await ready({ approvalThresholdPaise: 500 })
  const request = async () => {
    const { approvalId } = await api.requestApproval(o.cashierA, {
      kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 1000,
    }) as { approvalId: string }
    await approve(o, approvalId)
    return approvalId
  }
  const oldApproval = await request()
  const larger = await api.addLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, itemId: m.tea, qty: 1 }) as { version: number }
  const apply = (approvalId: string) => api.applyDiscount(o.cashierA, {
    orderId: ord.id, expectedVersion: larger.version, discountBp: 1000, approvalId,
  }) as Promise<{ version: number }>
  await assert.rejects(apply(oldApproval), (e) => code(e) === 'approval_expired')
  const applied = await apply(await request())
  const largerAgain = await api.addLine(o.cashierA, { orderId: ord.id, expectedVersion: applied.version, itemId: m.tea, qty: 1 }) as { version: number }
  await assert.rejects(sell(o, o.cashierA, { id: ord.id, version: largerAgain.version }), (e) => code(e) === 'approval_needed')
})

test('an approval older than 24 hours is refused', async () => {
  const { o, ord } = await ready()
  const req = (await api.requestApproval(o.cashierA, { kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 1000 })) as { approvalId: string }
  const [old] = (await authDb.execute<{ id: string }>(sql`insert into pos_approvals (institution_id, outlet_id, kind, target_id, binding, binding_hash,
    amount_paise, reason, requested_by, requested_at)
    select institution_id, outlet_id, kind, target_id, binding, binding_hash, amount_paise, reason, requested_by, now() - interval '25 hours'
    from pos_approvals where id = ${req.approvalId} returning id`)).rows
  await approve(o, old!.id)
  await assert.rejects(api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 1000, approvalId: old!.id }), (e) => code(e) === 'approval_expired')
})

test('a threshold of 5000 lets a 40 rupee discount through with no approval row', async () => {
  const { o, ord } = await ready({ approvalThresholdPaise: 5000 })
  const req = (await api.requestApproval(o.cashierA, { kind: 'discount', targetId: ord.id, reason: 'regular guest', discountBp: 2000 })) as { approvalId: string | null; needed: boolean }
  assert.equal(req.needed, false)
  assert.equal(req.approvalId, null)
  await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 2000 })
  const n = await withTenant(o.id, async (tx) => Number(((await tx.execute(sql`select count(*)::int as c from pos_approvals`)).rows[0] as { c: number }).c))
  assert.equal(n, 0)
})

test('cancelling an order with sent lines needs a cancel approval; without sent lines it does not', async () => {
  const { o, ord } = await ready()
  await api.cancelOrder(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, reason: 'guest left' })
  const o2 = await ready()
  await withTenant(o2.o.id, (tx) => tx.execute(sql`update pos_order_lines set kot_sent = true where order_id = ${o2.ord.id}`))
  await assert.rejects(api.cancelOrder(o2.o.cashierA, { orderId: o2.ord.id, expectedVersion: o2.ord.version, reason: 'guest left' }), (e) => code(e) === 'approval_needed')
  const req = (await api.requestApproval(o2.o.cashierA, { kind: 'cancel', targetId: o2.ord.id, reason: 'guest left' })) as { approvalId: string }
  await api.decideApproval(o2.o.managerA, { approvalId: req.approvalId, decision: 'approve' })
  await api.cancelOrder(o2.o.cashierA, { orderId: o2.ord.id, expectedVersion: o2.ord.version, reason: 'guest left', approvalId: req.approvalId })
  assert.equal((await api.getOrder(o2.o.cashierA, o2.ord.id)).order.status, 'cancelled')
})
