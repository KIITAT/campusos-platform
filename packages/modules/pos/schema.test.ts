import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { base, rawOutlet, waitingOn } from './test-support.test'

const TABLES = ['pos_outlets', 'pos_registers', 'pos_staff', 'pos_floors', 'pos_tables', 'pos_stations', 'pos_menu_items', 'pos_variants',
  'pos_modifier_groups', 'pos_modifiers', 'pos_item_groups', 'pos_combos', 'pos_combo_components', 'pos_menu_history', 'pos_guests', 'pos_loyalty_ledger',
  'pos_orders', 'pos_order_lines', 'pos_kots', 'pos_kot_lines', 'pos_series_counters', 'pos_sessions', 'pos_cash_movements', 'pos_approvals',
  'pos_checkouts', 'pos_bills', 'pos_bill_lines', 'pos_bill_taxes', 'pos_tenders', 'pos_credit_notes', 'pos_credit_lines', 'pos_credit_taxes',
  'pos_refunds', 'pos_postings', 'pos_prints', 'pos_receipt_emails', 'pos_idempotency_keys', 'pos_table_orders',
  'pos_recipe_lines', 'pos_bill_consumption', 'pos_wastage', 'pos_stock_counts', 'pos_stock_count_lines', 'pos_offline_leases', 'pos_offline_lost', 'pos_series_skips']

const code = (e: unknown) => {
  for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as never) if (x.code && /^\d{5}$/.test(x.code)) return x.code
  return undefined
}
const says = (e: unknown, what: RegExp) => {
  for (let x = e as { message?: string; cause?: unknown } | undefined; x; x = x.cause as never) if (what.test(String(x.message))) return true
  return false
}

/** An issued bill of the given total with its cash tender, in one owner transaction (the deferred trigger checks at commit). */
let orderNo = 0
async function bill(b: Awaited<ReturnType<typeof base>>, r: Awaited<ReturnType<typeof rawOutlet>>, o: { number: string; seq: number; register?: string; total?: number; tender?: number; lines?: number }) {
  const total = o.total ?? 10500
  const net = Math.round(total / 1.05)
  const id = crypto.randomUUID()
  const orderId = crypto.randomUUID()
  const checkoutId = crypto.randomUUID()
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`insert into pos_orders (id, institution_id, outlet_id, channel, status, business_date, order_no, created_by, opened_session_id)
      values (${orderId}, ${b.id}, ${r.outlet}, 'takeaway', 'billed', current_date, ${++orderNo}, ${b.admin.id}, ${r.session})`)
    await tx.execute(sql`insert into pos_checkouts (id, institution_id, outlet_id, order_id, order_version, session_id, register_id, total_paise, status, created_by, closed_at)
      values (${checkoutId}, ${b.id}, ${r.outlet}, ${orderId}, 2, ${r.session}, ${r.register}, ${total}, 'completed', ${b.admin.id}, now())`)
    await tx.execute(sql`insert into pos_bills (id, institution_id, outlet_id, register_id, session_id, order_id, checkout_id, number, series_scope, seq, business_date, issued_by,
        channel, order_no, issuer_name, issuer_gstin, issuer_state_code, fssai_no, place_of_supply, net_paise, tax_paise, rounding_paise, total_paise, snapshot_hash)
      values (${id}, ${b.id}, ${r.outlet}, ${o.register ?? r.register}, ${r.session}, ${orderId}, ${checkoutId}, ${o.number}, '2627', ${o.seq}, current_date, ${b.admin.id},
        'takeaway', ${o.seq}, 'Raw', '29AABCU9603R1ZM', '29', '12345678901234', '29', ${net}, ${total - net}, 0, ${total}, ${'a'.repeat(64)})`)
    await tx.execute(sql`insert into pos_bill_lines (institution_id, bill_id, seq, name, hsn_sac, qty_milli, rate_paise, taxable_paise)
      values (${b.id}, ${id}, 1, 'Tea', '9963', 2000, ${Math.round(net / 2)}, ${net})`)
    await tx.execute(sql`insert into pos_bill_taxes (institution_id, bill_id, template_id, component, rate_bp, taxable_paise, tax_paise)
      values (${b.id}, ${id}, gen_random_uuid(), 'CGST', 250, ${net}, ${total - net})`)
    await tx.execute(sql`insert into pos_tenders (institution_id, outlet_id, bill_id, session_id, method, amount_paise, recorded_by)
      values (${b.id}, ${r.outlet}, ${id}, ${r.session}, 'cash', ${o.tender ?? total}, ${b.admin.id})`)
  })
  return id
}

test('every pos table is isolated by tenant', async () => {
  const a = await base()
  const other = await base()
  const r = await rawOutlet(a.id, a.admin.id)
  await authDb.execute(sql`insert into pos_guests (institution_id, phone_norm) values (${a.id}, '9876543210')`)
  const cat = await authDb.execute<{ t: string; rls: boolean; pol: number }>(sql`
    select c.relname as t, c.relrowsecurity as rls,
           (select count(*)::int from pg_policies p where p.tablename = c.relname and p.policyname = c.relname || '_tenant_isolation') as pol
      from pg_class c where c.relname = any(${sql.raw(`array[${TABLES.map((t) => `'${t}'`).join(',')}]`)}) and c.relkind = 'r'`)
  assert.equal(cat.rows.length, TABLES.length)
  for (const row of cat.rows) assert.ok(row.rls && row.pol === 1, `${row.t} is not isolated`)
  for (const t of ['pos_outlets', 'pos_registers', 'pos_floors', 'pos_tables', 'pos_stations', 'pos_sessions', 'pos_guests']) {
    const n = await withTenant(other.id, async (tx) => Number(((await tx.execute(sql.raw(`select count(*)::int as c from ${t}`))).rows[0] as { c: number }).c))
    assert.equal(n, 0, `${t} leaks`)
    const mine = await withTenant(a.id, async (tx) => Number(((await tx.execute(sql.raw(`select count(*)::int as c from ${t}`))).rows[0] as { c: number }).c))
    assert.ok(mine >= 1, `${t} has no row for its owner`)
  }
  await assert.rejects(
    withTenant(other.id, (tx) => tx.execute(sql`insert into pos_floors (institution_id, outlet_id, name) values (${a.id}, ${r.outlet}, 'Sneaky')`)),
    (e) => code(e) === '42501',
  )
})

test('an issued bill cannot be updated or deleted', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const id = await bill(b, r, { number: 'XXA-2627-000001', seq: 1 })
  for (const stmt of [sql`update pos_bills set total_paise = 1 where id = ${id}`, sql`delete from pos_bills where id = ${id}`,
    sql`update pos_bill_lines set name = 'x' where bill_id = ${id}`, sql`update pos_bill_taxes set tax_paise = 1 where bill_id = ${id}`]) {
    const immutable = (e: unknown) => code(e) === '23514' && says(e, /issued documents are immutable/)
    await assert.rejects(authDb.execute(stmt), immutable)
    await assert.rejects(withTenant(b.id, (tx) => tx.execute(stmt)), (e) => code(e) === '42501' || immutable(e))
  }
})

test('an issued bill survives a parent delete under the hub grants', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const id = await bill(b, r, { number: 'XXA-2627-000001', seq: 1 })
  await assert.rejects(authDb.transaction(async (tx) => {
    await tx.execute(sql`grant delete on pos_sessions to campusos_app`)
    await tx.execute(sql`set local role campusos_app`)
    await tx.execute(sql`select set_config('app.institution_id', ${b.id}, true)`)
    await tx.execute(sql`delete from pos_sessions where id = ${r.session}`)
    // Roll back even if the assertion fails.
    assert.fail('deleting the bill session succeeded')
  }), (e) => code(e) === '23503')
  assert.equal((await withTenant(b.id, (tx) => tx.execute(sql`select id from pos_bills where id = ${id}`))).rows.length, 1)
})

test('recorded cash movements are immutable and keep their session', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const movement = (await withTenant(b.id, (tx) => tx.execute<{ id: string }>(sql`
    insert into pos_cash_movements (institution_id, session_id, kind, amount_paise, reason, by_user)
    values (${b.id}, ${r.session}, 'pay_in', 1000, 'drawer float', ${b.admin.id}) returning id`))).rows[0]!.id
  // Use the host's broader permissions even when the rest of the suite uses narrow migration grants.
  const appWrite = (statement: ReturnType<typeof sql>) => authDb.transaction(async (tx) => {
    await tx.execute(sql`grant update, delete on pos_cash_movements to campusos_app`)
    await tx.execute(sql`grant delete on pos_sessions to campusos_app`)
    await tx.execute(sql`set local role campusos_app`)
    await tx.execute(sql`select set_config('app.institution_id', ${b.id}, true)`)
    await tx.execute(statement)
    assert.fail('the cash record write succeeded')
  })
  await assert.rejects(appWrite(sql`delete from pos_sessions where id = ${r.session}`),
    (e) => (code(e) === '23001' || code(e) === '23503') && says(e, /foreign key constraint.*pos_cash_movements/))
  for (const statement of [sql`update pos_cash_movements set amount_paise = 1 where id = ${movement}`, sql`delete from pos_cash_movements where id = ${movement}`]) {
    await assert.rejects(appWrite(statement), (e) => code(e) === '23514' && says(e, /issued documents are immutable/))
  }
  assert.equal((await withTenant(b.id, (tx) => tx.execute(sql`select id from pos_cash_movements where id = ${movement}`))).rows.length, 1)
  await authDb.execute(sql`delete from institutions where id = ${b.id}`)
  assert.equal((await authDb.execute(sql`select id from pos_cash_movements where id = ${movement}`)).rows.length, 0)
})

test('a bill whose tenders do not add up cannot commit', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  await assert.rejects(bill(b, r, { number: 'XXA-2627-000001', seq: 1, tender: 10000 }), (e) => code(e) === '23514' && says(e, /tenders must equal the bill total/))
  const id = await bill(b, r, { number: 'XXA-2627-000002', seq: 2 })
  await assert.rejects(
    authDb.execute(sql`insert into pos_tenders (institution_id, outlet_id, bill_id, session_id, method, amount_paise, recorded_by) values (${b.id}, ${r.outlet}, ${id}, ${r.session}, 'cash', 100, ${b.admin.id})`),
    (e) => code(e) === '23514' && says(e, /tenders must equal the bill total/),
  )
})

test('a number is unique per tenant and a sequence per register', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  await bill(b, r, { number: 'XXA-2627-000001', seq: 1 })
  await assert.rejects(bill(b, r, { number: 'XXA-2627-000001', seq: 2 }), (e) => code(e) === '23505')
  await assert.rejects(bill(b, r, { number: 'XXA-2627-000009', seq: 1 }), (e) => code(e) === '23505')
  await bill(b, r, { number: 'XXB-2627-000001', seq: 1, register: r.register2 })
})

test('one open order per table', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const order = (n: number, status: string) => authDb.execute(sql`insert into pos_orders (institution_id, outlet_id, channel, table_id, status, business_date, order_no, created_by)
    values (${b.id}, ${r.outlet}, 'dine_in', ${r.table}, ${status}, current_date, ${n}, ${b.admin.id})`)
  await order(1, 'open')
  await assert.rejects(order(2, 'open'), (e) => code(e) === '23505')
  await assert.rejects(order(3, 'held'), (e) => code(e) === '23505')
  await order(4, 'billed')
})

test('one open session per register and per user', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const open = (reg: string, user: string) => authDb.execute(sql`insert into pos_sessions (institution_id, outlet_id, register_id, opened_by, business_date, opening_float_paise)
    values (${b.id}, ${r.outlet}, ${reg}, ${user}, current_date, 0)`)
  await assert.rejects(open(r.register, b.cashierA.id), (e) => code(e) === '23505')
  await assert.rejects(open(r.register2, b.admin.id), (e) => code(e) === '23505')
  await open(r.register2, b.cashierA.id)
})

test('an approval cannot be decided by its requester', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const id = (await authDb.execute<{ id: string }>(sql`insert into pos_approvals (institution_id, outlet_id, kind, target_id, binding, binding_hash, amount_paise, reason, requested_by)
    values (${b.id}, ${r.outlet}, 'discount', gen_random_uuid(), '{}'::jsonb, ${'b'.repeat(64)}, 100, 'regulars', ${b.cashierA.id}) returning id`)).rows[0]!.id
  await assert.rejects(
    authDb.execute(sql`update pos_approvals set status = 'approved', decided_by = requested_by, decided_at = now() where id = ${id}`),
    (e) => code(e) === '23514',
  )
  await authDb.execute(sql`update pos_approvals set status = 'approved', decided_by = ${b.managerA.id}, decided_at = now() where id = ${id}`)
})

async function creditable(b: Awaited<ReturnType<typeof base>>, r: Awaited<ReturnType<typeof rawOutlet>>) {
  const id = await bill(b, r, { number: `XXA-2627-${String(Math.floor(Math.random() * 900000) + 100000)}`, seq: Math.floor(Math.random() * 100000) + 10, total: 10500 })
  const line = (await authDb.execute<{ id: string }>(sql`select id from pos_bill_lines where bill_id = ${id}`)).rows[0]!.id
  const approval = (await authDb.execute<{ id: string }>(sql`insert into pos_approvals (institution_id, outlet_id, kind, target_id, binding, binding_hash, amount_paise, reason, requested_by)
    values (${b.id}, ${r.outlet}, 'credit', ${id}, '{}'::jsonb, ${'c'.repeat(64)}, 0, 'spilled', ${b.cashierA.id}) returning id`)).rows[0]!.id
  await authDb.execute(sql`update pos_approvals set status = 'approved', decided_by = ${b.managerA.id}, decided_at = now() where id = ${approval}`)
  return { id, line, approval }
}
let creditSeq = 0
const credit = (tx: { execute: typeof authDb.execute }, b: Awaited<ReturnType<typeof base>>, r: Awaited<ReturnType<typeof rawOutlet>>, c: Awaited<ReturnType<typeof creditable>>, qty: number, net: number, issuer = b.admin.id) => {
  const creditId = crypto.randomUUID()
  creditSeq += 1
  return tx.execute(sql`with n as (insert into pos_credit_notes (id, institution_id, outlet_id, bill_id, register_id, number, series_scope, seq, business_date, issued_by, approval_id, reason, net_paise, tax_paise, rounding_paise, total_paise, snapshot_hash)
      values (${creditId}, ${b.id}, ${r.outlet}, ${c.id}, ${r.register}, ${'XXAC' + String(creditSeq).padStart(6, '0')}, '2627', ${creditSeq + Math.floor(Math.random() * 1e6)}, current_date, ${issuer}, ${c.approval}, 'a spill on the table', ${net}, 0, 0, ${net}, ${'d'.repeat(64)}) returning id)
    insert into pos_credit_lines (institution_id, credit_id, bill_line_id, qty_milli, taxable_paise) select ${b.id}, id, ${c.line}, ${qty}, ${net} from n returning credit_id`)
}

test('the app role cannot record a credit as its approver', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const c = await creditable(b, r)
  await assert.rejects(withTenant(b.id, (tx) => credit(tx, b, r, c, 1000, 3000, b.managerA.id)),
    (e) => code(e) === '23514' && says(e, /credit approval/))
  await assert.rejects(withTenant(b.id, (tx) => credit(tx, b, r, { ...c, approval: crypto.randomUUID() }, 1000, 3000)),
    (e) => code(e) === '23514' && says(e, /credit approval/))
})

test('the app role cannot record or settle a refund as the credit approver', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const c = await creditable(b, r)
  const note = (await withTenant(b.id, (tx) => credit(tx, b, r, c, 1000, 3000))).rows[0] as { credit_id: string }
  const record = (recorder: string) => withTenant(b.id, (tx) => tx.execute(sql`insert into pos_refunds (institution_id, outlet_id, credit_id, method, amount_paise, status, recorded_by)
    values (${b.id}, ${r.outlet}, ${note.credit_id}, 'upi', 3000, 'pending_external', ${recorder})`))
  const samePerson = (e: unknown) => code(e) === '23514' && says(e, /refund approver/)
  await assert.rejects(record(b.managerA.id), samePerson)
  await record(b.cashierA.id)
  await assert.rejects(withTenant(b.id, (tx) => tx.execute(sql`update pos_refunds set status = 'paid', paid_at = now(), reference = 'REF-1234',
    paid_by = ${b.managerA.id} where credit_id = ${note.credit_id}`)), samePerson)
})

test('a paid refund cannot be changed or deleted', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const c = await creditable(b, r)
  const note = (await withTenant(b.id, (tx) => credit(tx, b, r, c, 1000, 3000))).rows[0] as { credit_id: string }
  await withTenant(b.id, (tx) => tx.execute(sql`insert into pos_refunds (institution_id, outlet_id, credit_id, method, amount_paise, status, recorded_by, paid_by, paid_at)
    values (${b.id}, ${r.outlet}, ${note.credit_id}, 'cash', 3000, 'paid', ${b.cashierA.id}, ${b.cashierA.id}, now())`))
  for (const statement of [sql`update pos_refunds set amount_paise = 1 where credit_id = ${note.credit_id}`, sql`delete from pos_refunds where credit_id = ${note.credit_id}`]) {
    await assert.rejects(withTenant(b.id, (tx) => tx.execute(statement)), (e) => code(e) === '23514' && says(e, /issued documents are immutable/))
  }
})

test('the credit caps hold', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  const c = await creditable(b, r)
  await withTenant(b.id, (tx) => credit(tx, b, r, c, 1500, 3000))
  await assert.rejects(withTenant(b.id, (tx) => credit(tx, b, r, c, 600, 3000)), (e) => code(e) === '23514' && says(e, /credit exceeds/))
  const d = await creditable(b, r)
  await assert.rejects(withTenant(b.id, (tx) => credit(tx, b, r, d, 100, 99999)), (e) => code(e) === '23514' && says(e, /credit exceeds the bill/))
  // Two credits written together cannot both fit.
  const e2 = await creditable(b, r)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const first = withTenant(b.id, async (tx) => { await credit(tx, b, r, e2, 1500, 3000); await gate })
  await new Promise((resolve) => setTimeout(resolve, 200))
  const second = withTenant(b.id, (tx) => credit(tx, b, r, e2, 1500, 3000))
  await waitingOn('%insert into%pos_credit_notes%')
  release()
  await first
  await assert.rejects(second, (e) => code(e) === '23514')
})

test('the loyalty balance cannot be overdrawn', async () => {
  const b = await base()
  const guest = (await authDb.execute<{ id: string }>(sql`insert into pos_guests (institution_id, phone_norm) values (${b.id}, '9876543211') returning id`)).rows[0]!.id
  const row = (kind: string, points: number) => withTenant(b.id, (tx) => tx.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points) values (${b.id}, ${guest}, ${kind}, ${points})`))
  await row('earn', 10)
  await assert.rejects(row('redeem', -11), (e) => code(e) === '23514' && says(e, /insufficient points/))
  await row('reverse_earn', -11)
})

test('a counter only moves forward by one and never disappears', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  await withTenant(b.id, (tx) => tx.execute(sql`insert into pos_series_counters (institution_id, series, counter_key, scope, last_value) values (${b.id}, 'bill', ${r.register}, '2627', 1)`))
  await assert.rejects(withTenant(b.id, (tx) => tx.execute(sql`update pos_series_counters set last_value = last_value + 2 where institution_id = ${b.id}`)), (e) => code(e) === '23514')
  await withTenant(b.id, (tx) => tx.execute(sql`update pos_series_counters set last_value = last_value + 1 where institution_id = ${b.id}`))
  const remove = sql`delete from pos_series_counters where institution_id = ${b.id}`
  await assert.rejects(authDb.execute(remove), (e) => code(e) === '23514')
  await assert.rejects(withTenant(b.id, (tx) => tx.execute(remove)), (e) => code(e) === '42501' || code(e) === '23514')
})

test('the gap check finds a missing number', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  await bill(b, r, { number: 'XXA-2627-000001', seq: 1 })
  await bill(b, r, { number: 'XXA-2627-000003', seq: 3 })
  await authDb.execute(sql`insert into pos_series_counters (institution_id, series, counter_key, scope, last_value) values (${b.id}, 'bill', ${r.register}, '2627', 3)`)
  const gaps = await withTenant(b.id, (tx) => tx.execute<{ g: number }>(sql`select pos_series_gaps as g from pos_series_gaps(${r.outlet}::uuid, 'bill', '2627', ${r.register}::uuid)`))
  assert.deepEqual(gaps.rows.map((x) => Number(x.g)), [2])
})

test('erase and purge hooks exist and are invoker', async () => {
  const b = await base()
  const r = await rawOutlet(b.id, b.admin.id)
  await authDb.execute(sql`insert into pos_staff (institution_id, outlet_id, user_id, capability) values (${b.id}, ${r.outlet}, ${b.cashierA.id}, 'cashier')`)
  const erased = (await authDb.execute<{ r: Record<string, number> }>(sql`select dpdp_subject.erase_pos(${b.cashierA.id}) as r`)).rows[0]!.r
  assert.deepEqual(erased, { pos_staff: 1, pos_guests: 0 })
  const order = (await authDb.execute<{ id: string }>(sql`insert into pos_orders (institution_id, outlet_id, channel, status, business_date, order_no, created_by, guest_name, guest_phone, guest_address, promised_at, updated_at)
    values (${b.id}, ${r.outlet}, 'delivery', 'billed', current_date, 1, ${b.admin.id}, 'Asha', '9876543210', '12 Lane', now(), now() - interval '31 days') returning id`)).rows[0]!.id
  await authDb.execute(sql`insert into pos_guests (institution_id, phone_norm, created_at) values (${b.id}, '9876543212', now() - interval '731 days')`)
  const purged = (await authDb.execute<{ r: Record<string, number> }>(sql`select dpdp_retention.purge_pos(${b.id}::uuid) as r`)).rows[0]!.r
  assert.equal(purged.pos_orders, 1)
  assert.equal(purged.pos_guests, 1)
  const o = (await authDb.execute<{ guest_name: string | null }>(sql`select guest_name from pos_orders where id = ${order}`)).rows[0]!
  assert.equal(o.guest_name, null)
  const inv = await authDb.execute<{ prosecdef: boolean }>(sql`select prosecdef from pg_proc where proname in ('erase_pos','purge_pos')`)
  assert.ok(inv.rows.length === 2 && inv.rows.every((x) => !x.prosecdef))
})
