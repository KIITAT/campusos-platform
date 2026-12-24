/**
 * The staging anonymiser (OPS-04, decision 389): refuses without the staging
 * switch, and inside a transaction removes names, e-mails, audit detail and
 * device tokens. Both tests roll back, so the database keeps its data.
 *
 *   node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/staging-anonymise.test.ts
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { eq } from '../packages/db/node_modules/drizzle-orm/index.js'
import { authDb, institutions, users } from '../packages/db/src/index'

const { Client } = createRequire(join(resolve(import.meta.dirname, '..'), 'packages/db/package.json'))('pg')
const sql = readFileSync(join(resolve(import.meta.dirname), 'staging-anonymise.sql'), 'utf8')

let client: InstanceType<typeof Client>
let inst: string
let userId: string
let staffId: string

before(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, 'p111-anon'))
  const [row] = await authDb.insert(institutions).values({ slug: 'p111-anon', name: 'Anon College', allowedEmailDomains: [] }).returning()
  inst = row!.id
  const [user] = await authDb.insert(users).values({ institutionId: inst, email: 'asha@p111.test', role: 'student' as never, name: 'Asha Verma' }).returning()
  userId = user!.id
  // Platform staff have no institution (P1-11 blocker 1).
  const [staff] = await authDb.insert(users).values({ institutionId: null, email: 'root@p111.test', role: 'super_admin' as never, name: 'Ravi Root' }).returning()
  staffId = staff!.id
  client = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await client.connect()
  await client.query(
    `insert into audit_log (institution_id, actor_id, actor_email, module_id, action, entity, entity_id, reason, detail)
     values ($1, $2, 'asha@p111.test', 'core', 'test', 'user', $2, 'because', $3)`,
    [inst, userId, JSON.stringify({ after: { name: 'Asha Verma' } })],
  )
  await client.query(`insert into assistant_events (institution_id, actor_id, turn_id, ordinal, kind, status, commitment) values ($1, $2, gen_random_uuid(), 0, 'question', 'received', repeat('a', 64))`, [inst, userId])
  await client.query(`insert into offline_devices (institution_id, user_id, code, label, data_key) values ($1, $2, 'A7K2', 'Asha phone', repeat('A', 43) || '=')`, [inst, userId])
  await client.query(
    `insert into offline_held (institution_id, id, author_id, kind, summary, body, code, message, uncertain, captured_at) values ($1, gen_random_uuid(), $2, 'fees.payment', 'Slip A7K2-0001: Asha Verma', '{}', 'period_closed', 'closed', false, now())`,
    [inst, userId],
  )
  // An invitation nobody accepted keeps only the invitee's address (review finding 5).
  await client.query(
    `insert into invitations (institution_id, email, role, token_hash, expires_at) values ($1, 'kavya@p111.test', 'student', md5(random()::text), now() + interval '1 day')`,
    [inst],
  )
})

after(async () => {
  await authDb.delete(users).where(eq(users.id, staffId))
  await client.end()
  await authDb.delete(institutions).where(eq(institutions.slug, 'p111-anon'))
})

test('refuses without the setting', async () => {
  await client.query('BEGIN')
  try {
    await assert.rejects(client.query(sql), /refusing to anonymise/)
  } finally {
    await client.query('ROLLBACK')
  }
})

test('anonymises inside the transaction', async () => {
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const u = (await client.query('select name, email, erased_at from users where id = $1', [userId])).rows[0]
    assert.equal(u.name, `Person ${userId.slice(0, 8)}`)
    assert.match(u.email, /@staging\.invalid$/)
    assert.equal(u.erased_at, null)
    const a = (await client.query('select detail, reason, actor_email from audit_log where institution_id = $1', [inst])).rows
    assert.ok(a.length > 0)
    for (const r of a) {
      assert.equal(r.detail, null)
      assert.equal(r.reason, 'redacted for staging')
      assert.equal(r.actor_email, null)
    }
    assert.equal((await client.query('select count(*)::int as n from device_tokens')).rows[0].n, 0)
    for (const t of ['offline_held', 'offline_devices']) assert.equal((await client.query(`select count(*)::int as n from ${t}`)).rows[0].n, 0, t)
    const staff = (await client.query('select name, email from users where id = $1', [staffId])).rows[0]
    assert.equal(staff.name, `Person ${staffId.slice(0, 8)}`)
    assert.match(staff.email, /@staging.invalid$/)
    const invited = (await client.query('select email from invitations where institution_id = $1', [inst])).rows
    assert.equal((await client.query('select count(*)::int as n from assistant_events')).rows[0].n, 0)
    assert.equal(invited.length, 1)
    assert.match(invited[0].email, /@staging.invalid$/)
  } finally {
    await client.query('ROLLBACK')
  }
})

// POS rows are seeded without their parents (replica role) and committed first: a foreign key is rechecked when the
// transaction that inserted a row updates it. The anonymiser rolls back; the seed is deleted afterwards.
test('anonymises the people the POS tables hold (NEW-1803)', async () => {
  const seeded = ['pos_guests', 'pos_orders', 'pos_table_orders', 'pos_receipt_emails']
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL session_replication_role = replica')
    await client.query(`insert into pos_guests (institution_id, phone_norm, name, email) values ($1, '9876543210', 'Meera Iyer', 'meera@p111.test')`, [inst])
    await client.query(
      `insert into pos_orders (institution_id, outlet_id, channel, business_date, order_no, guest_name, guest_phone, guest_address, promised_at, created_by)
       values ($1, gen_random_uuid(), 'delivery', current_date, 1, 'Meera Iyer', '98765 43210', '12 Lake Road', now(), $2)`,
      [inst, userId],
    )
    await client.query(
      `insert into pos_table_orders (institution_id, outlet_id, table_id, lines, guest_name, ref_hash) values ($1, gen_random_uuid(), gen_random_uuid(), '[{}]', 'Meera', repeat('a', 64))`,
      [inst],
    )
    await client.query(`insert into pos_receipt_emails (institution_id, bill_id, address, requested_by) values ($1, gen_random_uuid(), 'meera@p111.test', $2)`, [inst, userId])
    await client.query('COMMIT')
    await client.query('BEGIN')
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const one = async (table: string, cols: string) => (await client.query(`select ${cols} from ${table} where institution_id = $1`, [inst])).rows
    assert.deepEqual(await one('pos_guests', 'phone_norm'), [])
    assert.deepEqual(await one('pos_orders', 'guest_name, guest_phone, guest_address'), [{ guest_name: 'Guest', guest_phone: '9000000000', guest_address: 'Staging address' }])
    assert.deepEqual(await one('pos_table_orders', 'guest_name'), [{ guest_name: null }])
    assert.deepEqual(await one('pos_receipt_emails', 'address, status'), [{ address: null, status: 'failed' }])
  } finally {
    await client.query('ROLLBACK')
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica')
    for (const t of seeded) await client.query(`delete from ${t} where institution_id = $1`, [inst])
    await client.query('COMMIT')
  }
})

// NEW-2102: every column of the database is judged. It is either listed by the script, with what replaces it, or it is
// in staging-kept-columns.json as holding nothing about a person. Ids, timestamps and times of day are not asked about.
const kept: Record<string, string> = JSON.parse(readFileSync(join(resolve(import.meta.dirname), 'staging-kept-columns.json'), 'utf8'))
const catalogue = `
  select c.table_name as t, c.column_name as c, c.data_type as type, c.udt_name as udt, c.is_generated as generated,
         c.is_nullable as nullable, c.column_default as def, c.is_identity as identity
    from information_schema.columns c
    join pg_class k on k.relname = c.table_name and k.relnamespace = 'public'::regnamespace and k.relkind in ('r', 'p')
   where c.table_schema = 'public' order by 1, c.ordinal_position`
const notAsked = ['uuid', 'timestamp with time zone', 'timestamp without time zone', 'time without time zone']
type Column = { t: string; c: string; type: string; udt: string; generated: string; nullable: string; def: string | null; identity: string }
type Listed = { t: string; col: string; kind: string }

async function anonymise(): Promise<Listed[]> {
  await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
  await client.query(sql)
  return (await client.query(`select t, unnest(string_to_array(cols, ' ')) as col, kind from staging_columns`)).rows
}

async function rolledBack(run: () => Promise<void>) {
  await client.query('BEGIN')
  try {
    await run()
  } finally {
    await client.query('ROLLBACK')
  }
}

test('every column is judged', async () => {
  await rolledBack(async () => {
    const columns: Column[] = (await client.query(catalogue)).rows
    const listed = await anonymise()
    const isListed = new Set(listed.filter((l) => l.col !== '*').map((l) => `${l.t}.${l.col}`))
    const emptied = new Set(listed.filter((l) => l.col === '*').map((l) => l.t))
    const isKept = new Set(Object.entries(kept).flatMap(([t, cols]) => cols.split(' ').map((c) => `${t}.${c}`)))
    const exists = new Set(columns.map((c) => `${c.t}.${c.c}`))
    const unjudged = columns.filter((c) => !notAsked.includes(c.type) && !emptied.has(c.t))
      .map((c) => `${c.t}.${c.c}`).filter((k) => !isListed.has(k) && !isKept.has(k))
    assert.deepEqual(unjudged, [], 'judge these: a line in staging-anonymise.sql, or staging-kept-columns.json')
    assert.deepEqual([...isKept].filter((k) => !exists.has(k)), [], 'kept columns that do not exist')
    assert.deepEqual([...isListed].filter((k) => !exists.has(k)), [], 'listed columns that do not exist')
    assert.deepEqual([...isKept].filter((k) => isListed.has(k)), [], 'both kept and replaced')
  })
})

// One row per institution, so the seed has one.
const ONE_ROW = ['care_settings', 'fee_letter_settings', 'finance_tds_deductor']

// Two rows in every listed table carry a marker in every listed column. The checks and not-null rules of the seeded
// columns are lifted for the transaction; a check over replaced columns alone is asked again of the result.
test('nothing listed survives', async () => {
  await rolledBack(async () => {
    const columns: Column[] = (await client.query(catalogue)).rows
    await client.query('SAVEPOINT list')
    const listed = await anonymise()
    await client.query('ROLLBACK TO SAVEPOINT list')
    const marked = new Map<string, Set<string>>()
    for (const l of listed) {
      if (!marked.has(l.t)) marked.set(l.t, new Set())
      marked.get(l.t)!.add(l.col)
    }
    const tables = [...marked.keys()].filter((t) => columns.some((c) => c.t === t))
    const checks: { t: string; expr: string; cols: string[] }[] = (await client.query(`
      select k.relname as t, pg_get_expr(o.conbin, o.conrelid) as expr, o.conname as name,
             array(select a.attname::text from pg_attribute a where a.attrelid = o.conrelid and a.attnum = any(o.conkey)) as cols
        from pg_constraint o join pg_class k on k.oid = o.conrelid
       where o.contype = 'c' and o.connamespace = 'public'::regnamespace and k.relname = any($1)`, [tables])).rows
    for (const t of tables) {
      for (const c of (await client.query(`select conname from pg_constraint where contype in ('c', 'f') and conrelid = format('public.%I', $1::text)::regclass`, [t])).rows) {
        await client.query(`alter table "${t}" drop constraint "${c.conname}"`)
      }
    }

    const enumFirst = new Map<string, string>((await client.query(`select t.typname, (array_agg(e.enumlabel order by e.enumsortorder))[1] as label from pg_enum e join pg_type t on t.oid = e.enumtypid group by 1`)).rows.map((r: { typname: string; label: string }) => [r.typname, r.label]))
    const value = (c: Column, n: number, mark: boolean): string => {
      // A filler is particular to its column, so that no seeded row points at another.
      const text = mark ? `SENTINEL${n}` : `${c.t}.${c.c}.${n}`
      if (c.t === 'care_requests' && c.c === 'topic') return `'health'`
      if (c.t === 'reports_reports' && c.c === 'spec') return `'{"filters":[{"column":"a","op":"eq","value":"${text}"}]}'`
      // Documents whose check asks for a shape.
      if (c.t === 'pos_table_orders' && c.c === 'lines') return `'[{"note":"${text}"}]'`
      if (c.t === 'exam_report_card_templates' && c.c === 'template') return `'{"version":1,"signatory":"${text}"}'`
      if (c.t === 'exam_report_card_versions' && c.c === 'payload') return `'{"format":1,"templateRevision":1,"template":{},"report":{"name":"${text}","attendance":{}}}'`
      if (c.c === 'institution_id' && !mark) return `'${inst}'`
      switch (c.type) {
        case 'uuid': return 'gen_random_uuid()'
        case 'text': case 'character varying': return `'${text}'`
        case 'smallint': case 'integer': case 'bigint': case 'numeric': case 'double precision': return mark ? '7' : String(9000 + n)
        case 'boolean': return mark ? 'true' : 'false'
        case 'date': return `date '1987-06-0${n}'`
        case 'timestamp with time zone': case 'timestamp without time zone': return 'now()'
        case 'time without time zone': return `time '0${n}:00'`
        case 'jsonb': case 'json': return mark ? `'{"a":"${text}","b":[{"c":"${text}"}]}'` : `'{}'`
        case 'bytea': return `convert_to('${text}', 'UTF8')`
        case 'ARRAY': return c.udt === '_text' ? `array['${text}']` : c.udt.startsWith('_int') ? `array[${mark ? 7 : n}]` : `'{}'`
        case 'daterange': return `daterange(date '2026-01-0${n}', date '2026-01-0${n + 1}')`
        case 'xid8': return `'1'`
        case 'USER-DEFINED': return `'${enumFirst.get(c.udt)}'`
        default: throw new Error(`no seed value for ${c.t}.${c.c} (${c.type})`)
      }
    }

    await client.query('SET LOCAL session_replication_role = replica')
    for (const t of tables) {
      const own = columns.filter((c) => c.t === t && c.generated === 'NEVER')
      const marks = marked.get(t)!
      for (const c of own.filter((c) => marks.has(c.c) && c.nullable === 'NO')) {
        const pk = (await client.query(`select 1 from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indisprimary and i.indrelid = format('public.%I', $1::text)::regclass and a.attname = $2`, [t, c.c])).rowCount
        if (!pk) await client.query(`alter table "${t}" alter column "${c.c}" drop not null`)
      }
      const filled = own.filter((c) => marks.has(c.c) || marks.has('*') || (c.nullable === 'NO' && c.def === null && c.identity === 'NO'))
      for (const n of [1, 2]) {
        await client.query(`insert into "${t}" (${filled.map((c) => `"${c.c}"`).join(', ')}) values (${filled.map((c) => value(c, n, marks.has(c.c))).join(', ')}) on conflict do nothing`)
      }
    }
    await client.query('SET LOCAL session_replication_role = origin')
    // Two rows, so that a replacement which must differ from row to row is seen to.
    const single: string[] = []
    for (const t of tables) if ((await client.query(`select count(*)::int as n from "${t}"`)).rows[0].n < 2) single.push(t)
    assert.deepEqual(single, ONE_ROW, 'tables seeded with fewer than two rows')
    await anonymise()

    const left: string[] = []
    for (const l of listed) {
      const c = columns.find((c) => c.t === l.t && c.c === l.col)
      if (l.col === '*') {
        const all = (await client.query(`select count(*)::int as n from "${l.t}"`)).rows[0].n
        if (all > 0) left.push(`${l.t}: ${all} rows`)
        continue
      }
      if (!c) continue
      const col = `"${l.col}"`
      if (c.nullable === 'NO' && (await client.query(`select 1 from "${l.t}" where ${col} is null`)).rowCount) left.push(`${l.t}.${l.col} is emptied but may not be`)
      const still =
        c.type === 'boolean' ? `${col} is true`
        : ['smallint', 'integer', 'bigint', 'numeric', 'double precision'].includes(c.type) ? `${col} = 7`
        : c.type === 'date' ? `${col} between date '1987-06-01' and date '1987-06-02'`
        : c.type === 'bytea' ? `position(convert_to('SENTINEL', 'UTF8') in ${col}) > 0`
        : c.t === 'care_requests' && c.c === 'topic' ? `${col} = 'health'`
        : c.t === 'attendance_excuses' && c.c === 'kind' ? `${col} = 'medical'`
        : c.type === 'USER-DEFINED' ? 'false'
        : c.udt.startsWith('_int') ? `7 = any(${col})`
        : `lower(${col}::text) like '%sentinel%'`
      const n = (await client.query(`select count(*)::int as n from "${l.t}" where ${still}`)).rows[0].n
      if (n > 0) left.push(`${l.t}.${l.col}`)
    }
    assert.deepEqual(left, [])

    const broken: string[] = []
    for (const k of checks.filter((k) => k.cols.every((c) => marked.get(k.t)!.has(c)))) {
      const n = (await client.query(`select count(*)::int as n from "${k.t}" where not (${k.expr})`)).rows[0].n
      if (n > 0) broken.push(`${k.t}: ${k.expr}`)
    }
    assert.deepEqual(broken, [], 'a replacement value breaks a check')
  })
})

// NEW-2132: a module that is not installed is passed over.
test('runs where modules are not installed', async () => {
  await rolledBack(async () => {
    for (const t of ['documents_signatures', 'documents_sign_requests', 'documents_files', 'hr_staff', 'mentor_leave_applications', 'regulator_student_facts']) {
      await client.query(`drop table ${t} cascade`)
    }
    // Their erasure functions arrive with the modules, so without them there are none.
    for (const m of ['documents', 'hr', 'mentoring', 'regulator']) await client.query(`drop function if exists dpdp_subject.erase_${m.replace('-', '_')}(text)`)
    await anonymise()
  })
})

// A replaced column under a unique index must get values that differ from row to row, or a second row stops the script.
test('a unique index keeps its rows apart', async () => {
  await rolledBack(async () => {
    const listed = await anonymise()
    const differs = (kind: string) => ['unique', 'email', 'acct', 'hex', 'handled', 'null'].includes(kind) || kind.includes('nextval')
    const indexes: { name: string; t: string; cols: string[] }[] = (await client.query(`
      select i.indexrelid::regclass::text as name, k.relname as t,
             array(select a.attname::text from pg_attribute a where a.attrelid = i.indrelid and a.attnum = any(i.indkey)
                   union select a.attname::text from pg_depend d join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
                    where d.classid = 'pg_class'::regclass and d.objid = i.indexrelid and d.refobjid = i.indrelid) as cols
        from pg_index i join pg_class k on k.oid = i.indrelid
       where i.indisunique and k.relnamespace = 'public'::regnamespace`)).rows
    const clash = indexes.filter((i) => {
      const replaced = listed.filter((l) => l.t === i.t && i.cols.includes(l.col))
      return replaced.length > 0 && !replaced.some((l) => differs(l.kind))
    })
    assert.deepEqual(clash.map((i) => i.name), [])
  })
})
