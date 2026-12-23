import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, test } from 'node:test'
import type { Client } from 'pg'
import './env'

const pg = createRequire(import.meta.url)('pg') as typeof import('pg')

/**
 * What the assistant's login can reach, asked of the catalogue (P2-31, D2520 to D2525). A new table, column, sequence,
 * schema or function that it can reach fails here by name. It never skips: without the role it fails.
 * To let it read something: a row in ai_read_allowlist by a migration, and the same columns here, in one reviewed commit.
 */
const READ: Record<string, string[]> = {
  ai_settings: ['institution_id', 'agent', 'enabled'],
  ai_runs: ['institution_id', 'id', 'agent', 'status'],
  finance_bank_accounts: ['institution_id', 'id', 'account_id', 'archived_at'],
  finance_bank_statement_lines: ['institution_id', 'id', 'bank_account_id', 'txn_date', 'withdrawal_paise', 'deposit_paise', 'status', 'matched_line_id'],
  finance_journal_entries: ['institution_id', 'id', 'posting_date', 'reversal_of'],
  finance_journal_lines: ['institution_id', 'id', 'entry_id', 'account_id', 'debit_paise', 'credit_paise'],
}
const PROPOSE: Record<string, string[]> = {
  ai_proposals: ['institution_id', 'run_id', 'kind', 'subject', 'inputs', 'inputs_digest', 'command', 'reason', 'code_version'],
}
/** Ordinary functions every login may run. They read with the caller's own rights, so they show this login nothing. */
const PUBLIC_FUNCTIONS = ['academic_class_busy', 'chat_owner_acts', 'exam_mark_snapshot', 'finance_doc_creator', 'finance_single_officer', 'pos_series_gaps']
const NEVER = /(care|counsel|apaar|aadhaar|pan|identity|account_number|ifsc|email|phone|token|password|secret|name|address|dob|birth)/

const ownerUrl = process.env.MIGRATION_DATABASE_URL!
const aiUrl = process.env.AI_DATABASE_URL ?? (() => {
  const u = new URL(process.env.DATABASE_URL!)
  u.username = 'campusos_ai'
  u.password = 'campusos_ai'
  return u.href
})()
const OWN = `n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'`

let owner: Client
let ai: Client
before(async () => {
  owner = new pg.Client({ connectionString: ownerUrl })
  await owner.connect()
  const role = await owner.query(`select 1 from pg_roles where rolname = 'campusos_ai'`)
  assert.equal(role.rowCount, 1, 'the role campusos_ai is missing: run docker/init.sql, or create it as that file does')
  ai = new pg.Client({ connectionString: aiUrl })
  await ai.connect()
})
after(async () => { await ai?.end(); await owner?.end() })

async function reach(c: Client): Promise<string[]> {
  const relations = await c.query<{ what: string }>(`
    select format('%s.%s: %s', n.nspname, c.relname, p.name) as what
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) as p(name)
     where ${OWN} and c.relkind in ('r','p','v','m','f') and has_table_privilege('campusos_ai', c.oid, p.name)
    union all
    select format('%s.%s.%s: %s', n.nspname, c.relname, a.attname, p.name)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) as p(name)
     where ${OWN} and c.relkind in ('r','p','v','m','f') and has_column_privilege('campusos_ai', c.oid, a.attnum, p.name)
    union all
    select format('sequence %s.%s', n.nspname, c.relname)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where ${OWN} and case when c.relkind = 'S' then has_sequence_privilege('campusos_ai', c.oid, 'USAGE, SELECT, UPDATE') else false end
    union all
    select format('schema %s: %s', n.nspname, p.name) from pg_namespace n cross join unnest(array['USAGE','CREATE']) as p(name)
     where ${OWN} and has_schema_privilege('campusos_ai', n.oid, p.name)
    union all
    select format('%s function %s', case when f.prosecdef then 'definer' else 'invoker' end, f.proname)
      from pg_proc f join pg_namespace n on n.oid = f.pronamespace
     where ${OWN} and (f.prorettype <> 'trigger'::regtype or f.prosecdef) and has_function_privilege('campusos_ai', f.oid, 'EXECUTE')
       and not exists (select 1 from pg_depend d where d.objid = f.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e')
     order by 1`)
  return relations.rows.map((r) => r.what)
}

async function allowed(): Promise<Set<string>> {
  const there = new Set((await owner.query<{ relname: string }>(`select relname from pg_class where relnamespace = 'public'::regnamespace`)).rows.map((r) => r.relname))
  const out = ['schema public: USAGE', ...PUBLIC_FUNCTIONS.map((f) => `invoker function ${f}`)]
  for (const [table, columns] of Object.entries(READ)) if (there.has(table)) out.push(...columns.map((c) => `public.${table}.${c}: SELECT`))
  for (const [table, columns] of Object.entries(PROPOSE)) if (there.has(table)) out.push(...columns.map((c) => `public.${table}.${c}: INSERT`))
  return new Set(out)
}

test('the assistant login has no special attribute, no membership and owns nothing', async () => {
  const { rows } = await owner.query(`
    select rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication, rolinherit,
           (select count(*)::int from pg_auth_members m where m.member = r.oid or m.roleid = r.oid) as memberships,
           (select count(*)::int from pg_class c where c.relowner = r.oid) + (select count(*)::int from pg_proc f where f.proowner = r.oid) as owned
      from pg_roles r where rolname = 'campusos_ai'`)
  assert.deepEqual(rows[0], { rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolinherit: false, memberships: 0, owned: 0 })
})

test('the assistant login reaches the reviewed list and nothing else', async () => {
  const may = await allowed()
  const does = await reach(owner)
  assert.deepEqual(does.filter((x) => !may.has(x)), [], 'reachable and not on the reviewed list')
  const has = new Set(does)
  assert.deepEqual([...may].filter((x) => !x.startsWith('invoker') && !has.has(x)), [], 'on the reviewed list and not granted')
})

test('no reviewed column names a person, a secret or care data', () => {
  assert.deepEqual(Object.entries(READ).flatMap(([t, cs]) => [t, ...cs]).filter((x) => NEVER.test(x)), [])
})

test('insert, update, delete and truncate are refused on every table', async () => {
  const { rows } = await owner.query<{ s: string; t: string; c: string }>(`
    select n.nspname as s, c.relname as t, (select a.attname from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and a.attidentity <> 'a' order by a.attnum limit 1) as c
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${OWN} and c.relkind in ('r','p') order by 1, 2`)
  assert.ok(rows.length > 40, 'the core tables are there')
  const id = (x: string) => '"' + x.replaceAll('"', '""') + '"'
  const wrong: string[] = []
  for (const { s, t, c } of rows) {
    const at = `${id(s)}.${id(t)}`
    for (const q of [`insert into ${at} default values`, `update ${at} set ${id(c)} = ${id(c)}`, `delete from ${at}`, `truncate ${at}`]) {
      await ai.query('begin')
      const code = await ai.query(q).then(() => 'accepted', (e: { code?: string }) => e.code)
      await ai.query('rollback')
      if (code !== '42501') wrong.push(`${q}: ${code}`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('every security-definer function refuses the assistant login', async () => {
  const { rows } = await owner.query<{ call: string }>(`
    select format('select %I.%I(%s)', n.nspname, f.proname, (select string_agg(format('null::%s', format_type(t, null)), ', ' order by o) from unnest(f.proargtypes::oid[]) with ordinality as x(t, o))) as call
      from pg_proc f join pg_namespace n on n.oid = f.pronamespace
     where ${OWN} and f.prosecdef and f.prorettype <> 'trigger'::regtype order by 1`)
  assert.ok(rows.length > 0)
  for (const { call } of rows) {
    await ai.query('begin')
    await assert.rejects(ai.query(call), (e: { code?: string }) => e.code === '42501', call)
    await ai.query('rollback')
  }
})

test('the check sees a new hole: a granted table, a column, a PUBLIC table and new definer functions', async () => {
  await owner.query('begin')
  try {
    await owner.query(`
      create table ai_hole_one (id int); grant delete on ai_hole_one to campusos_ai;
      create table ai_hole_two (id int, secret_note text); grant select (secret_note) on ai_hole_two to campusos_ai;
      create table ai_hole_three (id int); grant insert on ai_hole_three to public;
      create function ai_hole_four() returns int language sql security definer as 'select 1';
      create function ai_hole_five() returns trigger language plpgsql security definer as 'begin return new; end'`)
    const may = await allowed()
    const holes = (await reach(owner)).filter((x) => !may.has(x))
    for (const x of ['public.ai_hole_one: DELETE', 'public.ai_hole_two.secret_note: SELECT', 'public.ai_hole_three: INSERT', 'definer function ai_hole_four', 'definer function ai_hole_five']) assert.ok(holes.includes(x), x)
  } finally {
    await owner.query('rollback')
  }
})

/** The catalogue says what is granted; these sign in and try it, so the refusal itself is seen. */
const quoted = (x: string) => '"' + x.replaceAll('"', '""') + '"'
const code = async (q: string): Promise<string> => {
  await ai.query('begin')
  try {
    return await ai.query(q).then(() => 'accepted', (e: { code?: string }) => e.code ?? 'error')
  } finally {
    await ai.query('rollback')
  }
}

test('reading is refused on every relation and every column that is not on the list', async () => {
  const { rows } = await owner.query<{ s: string; t: string; columns: string[] }>(`
    select n.nspname as s, c.relname as t, array_agg(a.attname::text order by a.attnum) as columns
      from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
     where ${OWN} and c.relkind in ('r','p','v','m','f') group by 1, 2 order by 1, 2`)
  assert.ok(rows.length > 40)
  const wrong: string[] = []
  for (const { s, t, columns } of rows) {
    const at = `${quoted(s)}.${quoted(t)}`
    const listed = s === 'public' ? READ[t] ?? [] : []
    for (const q of [`select * from ${at}`, ...columns.filter((c) => !listed.includes(c)).map((c) => `select ${quoted(c)} from ${at}`)]) {
      // A table whose every column is listed may be read with a star.
      if (q.startsWith('select *') && columns.every((c) => listed.includes(c))) continue
      const got = await code(q)
      if (got !== '42501') wrong.push(`${q}: ${got}`)
    }
  }
  assert.deepEqual(wrong, [])
})

test('every sequence refuses the assistant login', async () => {
  const { rows } = await owner.query<{ at: string }>(`
    select format('%I.%I', n.nspname, c.relname) as at from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${OWN} and c.relkind = 'S' order by 1`)
  for (const { at } of rows) {
    for (const q of [`select nextval('${at}')`, `select last_value from ${at}`, `select setval('${at}', 1)`]) assert.equal(await code(q), '42501', q)
  }
})

test('a table, view, sequence and function made later start closed', async () => {
  const drop = `drop view if exists ai_later_view; drop function if exists ai_later_fn(); drop sequence if exists ai_later_seq; drop table if exists ai_later`
  await owner.query(drop)
  try {
    // Committed, with no grant of its own: what a later module's migration does. A later function must revoke PUBLIC, as every definer does.
    await owner.query(`
      create table ai_later (id int, note text);
      create view ai_later_view with (security_invoker) as select * from ai_later;
      create sequence ai_later_seq;
      create function ai_later_fn() returns int language sql security definer as 'select 1';
      revoke all on function ai_later_fn() from public`)
    for (const q of ['select * from ai_later', 'insert into ai_later values (1)', 'update ai_later set id = 2', 'delete from ai_later', 'truncate ai_later',
      'select * from ai_later_view', `select nextval('ai_later_seq')`, 'select ai_later_fn()']) assert.equal(await code(q), '42501', q)
  } finally {
    await owner.query(drop)
  }
})

test('the assistant login can make nothing in our schemas', async () => {
  for (const q of ['create table public.ai_mine (id int)', 'create view public.ai_mine as select 1', 'create function public.ai_mine() returns int language sql as \'select 1\'', 'create schema ai_mine']) {
    assert.equal(await code(q), '42501', q)
  }
})
