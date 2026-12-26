import { readFileSync } from 'node:fs'
import pg from 'pg'
import { validateLoadEnvironment } from '../seed'

/** The college was written with triggers off: prove what they would have enforced. Prints every problem, and each table that is still empty. */
async function main() {
  validateLoadEnvironment({ ...process.env, LOAD_SCALE: 'smoke' })
  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL, ssl: process.env.LOAD_TLS_CA ? { servername: 'postgres', ca: readFileSync(process.env.LOAD_TLS_CA, 'utf8') } : undefined })
  await client.connect()
  let bad = 0
  const problem = (what: string, n: number) => { bad++; process.stdout.write(`PROBLEM ${what}: ${n}\n`) }
  const one = async (q: string) => Number((await client.query(q)).rows[0].n)
  await client.query("set work_mem = '256MB'")
  const { rows: keys } = await client.query(`select c.conname, c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent,
      (select array_agg(quote_ident(attname) order by k.ord) from unnest(c.conkey) with ordinality k(n, ord) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n) as cols,
      (select array_agg(quote_ident(attname) order by k.ord) from unnest(c.confkey) with ordinality k(n, ord) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n) as refs
    from pg_constraint c where c.contype = 'f' and c.connamespace = 'public'::regnamespace`)
  for (const k of keys) {
    if (k.refs.length === 1 && k.parent === 'institutions') continue
    const n = await one(`select count(*) n from ${k.child} c where ${k.cols.map((c: string) => `c.${c} is not null`).join(' and ')} and not exists (select 1 from ${k.parent} p where ${k.cols.map((c: string, i: number) => `p.${k.refs[i]} = c.${c}`).join(' and ')})`)
    if (n) problem(`${k.child}.${k.conname}`, n)
  }
  const unbalanced = await one('select count(*) n from (select entry_id from finance_journal_lines group by 1 having sum(debit_paise) <> sum(credit_paise) or count(*) < 2) x')
  if (unbalanced) problem('journal entries out of balance', unbalanced)
  const chainless = await one('select count(*) n from audit_log a where not exists (select 1 from audit_chain c where c.audit_id = a.id)')
  if (chainless) problem('audit rows without a seal', chainless)
  // The seal is recomputed on a sample: the newest 2,000 links.
  const broken = await one(`select count(*) n from (select * from audit_chain order by seq desc limit 2000) c join audit_log a on a.id = c.audit_id
    where c.hash <> campusos_audit_hash(c.prev_hash, a.institution_id::text, c.seq, a.id, a.at, a.institution_id, a.actor_id, a.module_id, a.action, a.entity, a.entity_id, a.actor_email, a.reason, a.detail, a.salt)`)
  if (broken) problem('audit seals that do not match', broken)
  const { rows: tables } = await client.query(`select relname from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace order by 1`)
  const empty: string[] = []
  for (const t of tables) if (!(await client.query(`select 1 from "${t.relname}" limit 1`)).rowCount) empty.push(t.relname)
  process.stdout.write(`${keys.length} foreign keys checked, ${bad} problems\nempty (${empty.length} of ${tables.length}): ${empty.join(' ')}\n`)
  await client.end()
  if (bad) process.exitCode = 1
}
void main()
