// Installed access inventory (P1-15a.4): what the application and auth roles, and PUBLIC, may do in the
// public schema after migrate and install --all. Read with the owner login, from the catalogue, exactly as
// stored: relation ACLs (a null ACL is the owner default and exploded as such), column ACLs, and
// SECURITY DEFINER functions with their execute grants. Sorted, so a diff is a drift.
//   node scripts/snapshot-grants.mjs [--write]   prints the inventory, or writes packages/db/src/grants-inventory.json
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

export const ROLES = ['campusos_app', 'campusos_auth']

const RELATIONS = `
select n.nspname || '.' || c.relname as object, c.relkind::text as kind,
       case when a.grantee = 0 then 'PUBLIC' else r.rolname end as role, a.privilege_type as privilege
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  cross join lateral aclexplode(coalesce(c.relacl, acldefault((case when c.relkind = 'S' then 's' else 'r' end)::"char", c.relowner))) a
  left join pg_roles r on r.oid = a.grantee
 where c.relkind in ('r', 'p', 'v', 'm', 'S')
   and (a.grantee = 0 or r.rolname = any($1))
 order by 1, 3, 4`

const COLUMNS = `
select n.nspname || '.' || c.relname || '.' || t.attname as object,
       case when a.grantee = 0 then 'PUBLIC' else r.rolname end as role, a.privilege_type as privilege
  from pg_attribute t
  join pg_class c on c.oid = t.attrelid
  join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
  cross join lateral aclexplode(t.attacl) a
  left join pg_roles r on r.oid = a.grantee
 where t.attacl is not null and not t.attisdropped
   and (a.grantee = 0 or r.rolname = any($1))
 order by 1, 2, 3`

const FUNCTIONS = `
select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as object,
       p.prosecdef as definer,
       case when a.grantee = 0 then 'PUBLIC' else r.rolname end as role
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace and n.nspname = 'public'
  cross join lateral aclexplode(coalesce(p.proacl, acldefault('f'::"char", p.proowner))) a
  left join pg_roles r on r.oid = a.grantee
 where p.prosecdef and a.privilege_type = 'EXECUTE'
   and (a.grantee = 0 or r.rolname = any($1))
 order by 1, 3`

const group = (rows, key, value) => {
  const out = {}
  for (const row of rows) (out[row[key]] ??= []).push(value(row))
  return out
}

/** @param {{ query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> }} client the owner connection */
export async function snapshot(client, roles = ROLES) {
  const relations = (await client.query(RELATIONS, [roles])).rows
  const columns = (await client.query(COLUMNS, [roles])).rows
  const functions = (await client.query(FUNCTIONS, [roles])).rows
  const byRole = (rows, grants) => {
    const out = {}
    for (const [object, items] of Object.entries(grants)) {
      const per = {}
      for (const item of items) (per[item.role] ??= []).push(item.privilege)
      out[object] = Object.fromEntries(Object.entries(per).map(([r, p]) => [r, [...new Set(p)].sort()]).sort(([a], [b]) => a.localeCompare(b)))
    }
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)))
  }
  return {
    roles,
    relations: byRole(relations, group(relations, 'object', (r) => ({ role: r.role, privilege: r.privilege }))),
    columns: byRole(columns, group(columns, 'object', (r) => ({ role: r.role, privilege: r.privilege }))),
    definerFunctions: Object.fromEntries(Object.entries(group(functions, 'object', (r) => r.role)).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...new Set(v)].sort()])),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const require = createRequire(resolve(import.meta.dirname, '../packages/db/package.json'))
  const pg = require('pg')
  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  client.on('error', (e) => {
    console.error(JSON.stringify({ event: 'db.client_error', client: 'snapshot-grants', code: e.code ?? null }))
    process.exitCode = 1
  })
  await client.connect()
  try {
    const inventory = await snapshot(client)
    const text = JSON.stringify(inventory, null, 1) + String.fromCharCode(10)
    if (process.argv.includes('--write')) writeFileSync(resolve(import.meta.dirname, '../packages/db/src/grants-inventory.json'), text)
    else process.stdout.write(text)
  } finally {
    await client.end()
  }
}
