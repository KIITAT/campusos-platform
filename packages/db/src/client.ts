import './env'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Pool } from 'pg'
import { dbTlsOptions } from './db-tls'
import { drizzle } from 'drizzle-orm/node-postgres'
import { sql } from 'drizzle-orm'
import * as schema from './schema'

// One driver, one code path. node-postgres speaks the standard Postgres wire
// protocol, so local Docker and Neon differ only by DATABASE_URL. Point it at
// Neon's *-pooler host in production; SET LOCAL is transaction-scoped and
// therefore safe under PgBouncer transaction pooling.
/**
 * Listens on every client of a pool, because pg-pool does not while one is checked out: unheard, a lost connection ends
 * the process (NEW-1180). It also gives that client back. drizzle sends `begin` before its `try/finally`, so a client
 * whose connection dies there is otherwise never released, and the pool stays one slot short for good (NEW-3015).
 * An `error` on a client means its connection is unusable, so no healthy client is thrown away.
 */
export function guardPool(pool: Pool, name: string): Pool {
  return pool.on('connect', (client) => client.on('error', (e: Error & { code?: string }) => {
    const release = client.release
    client.release = () => {} // drizzle and pg-pool release it again when their query fails
    try {
      release.call(client, e)
    } catch {
      return // it was idle, not held: pg-pool's own listener removes it and the pool's `error` handler logs it
    }
    console.error(JSON.stringify({ event: 'db.pool_client_error', pool: name, code: e.code ?? null }))
  }))
}

/**
 * The one seam a plugin shares with its host.
 *
 * An installed plugin carries its own copy of this package -- it is bundled, so
 * that it can be loaded by plain Node without a build step at the institution.
 * What it must *not* carry is a second connection pool: two pools against the
 * same database would double the connection count and, worse, make "how many
 * connections is CampusOS using" unanswerable from either side.
 *
 * So the host publishes its pool on a global before loading any plugin, and a
 * plugin's copy of this file finds it there. Everything else in the plugin --
 * drizzle, the table definitions, withTenant -- is its own, and none of it
 * crosses the boundary: a handler takes a plain actor and a Request and returns
 * JSON. The pool is the only shared object, and a pool is designed to be shared.
 */
const shared = (globalThis as { __campusosPool?: Pool }).__campusosPool

const pool =
  shared ??
  guardPool(new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: dbTlsOptions(process.env, process.env.DATABASE_URL ?? ''),
    connectionTimeoutMillis: 5000,
    statement_timeout: 120000,
    max: 5, // ponytail: fine for serverless + local; tune if pool waits show up in traces
  }), 'core')
    .on('error', (e) => console.error(JSON.stringify({ event: 'db.pool_idle_error', pool: 'core', code: (e as { code?: string }).code ?? null })))

/** Called once by the host, before the first plugin is loaded. */
export function useSharedPool(p: Pool): void {
  ;(globalThis as { __campusosPool?: Pool }).__campusosPool = p
}

/** The pool this process is using, for the host to publish to its plugins. */
export const corePool = pool

/** Restricted role. RLS applies. Use withTenant() for anything tenant-scoped. */
export const db = drizzle(pool, { schema })

/**
 * Auth role (`AUTH_DATABASE_URL`). Bypasses RLS -- for identity and the
 * control plane only: the Auth.js adapter, device tokens, and the host's
 * institution and entitlement writes.
 *
 * Sign-in looks a user up by email before any subdomain-derived tenant context
 * exists, so it cannot run under the users RLS policy. Confining that to one
 * exported handle keeps the bypass to a single, greppable code path; every
 * other query path must use `db`, whose role has no grant on these tables at
 * all (SEC-05).
 *
 * Without `AUTH_DATABASE_URL` this falls back to the owner. The console and the
 * install CLI rely on that on purpose; the web server refuses to start in
 * production without it (SEC-14).
 */
let ownerDb: ReturnType<typeof drizzle> | null = null

const owner = () =>
  (ownerDb ??= drizzle(
    // Five, not two: every mobile request resolves its bearer token here.
    guardPool(new Pool({ connectionString: process.env.AUTH_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL, ssl: dbTlsOptions(process.env, process.env.AUTH_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL ?? ''), connectionTimeoutMillis: 5000, statement_timeout: process.env.AUTH_DATABASE_URL ? 30000 : 0, max: 5 }), 'auth')
      .on('error', (e) => console.error(JSON.stringify({ event: 'db.pool_idle_error', pool: 'auth', code: (e as { code?: string }).code ?? null }))),
    { schema },
  ))

/**
 * Constructed on first use rather than at import.
 *
 * Eagerly, this opened an owner-role pool in every process that imported the
 * package -- including an installed plugin, which has no business holding one
 * and no owner credentials to hold it with. Nothing that reaches for `authDb`
 * is on a hot path, so the lazy handle costs nothing and the bypass now exists
 * only where it is actually used.
 */
export const authDb = new Proxy({} as ReturnType<typeof drizzle>, {
  get(_target, prop) {
    const instance = owner()
    const value = Reflect.get(instance, prop) as unknown
    return typeof value === 'function' ? value.bind(instance) : value
  },
  // Drizzle identifies a database by walking its prototype chain, and so does
  // the Auth.js adapter through it -- an empty target would answer "Unsupported
  // database type". Forwarding these makes the handle indistinguishable from
  // the instance behind it, which is the only way a lazy handle is safe to hand
  // to code that inspects what it was given.
  getPrototypeOf() {
    return Object.getPrototypeOf(owner()) as object
  },
  has(_target, prop) {
    return Reflect.has(owner(), prop)
  },
  ownKeys() {
    return Reflect.ownKeys(owner())
  },
  getOwnPropertyDescriptor(_target, prop) {
    const descriptor = Reflect.getOwnPropertyDescriptor(owner(), prop)
    // A proxy may not report a non-configurable property its target lacks.
    return descriptor && { ...descriptor, configurable: true }
  },
})

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * The batch a withTenant call is running inside, if any. Set only by
 * withTenantBatch, so every ordinary request keeps its own transaction.
 */
// On globalThis beside the pool: Next bundles one copy of this file per layer
// (page render, route handler), and a batch opened by one copy must be seen by
// a plugin's withTenant running on another (NEW-660).
type Batch = AsyncLocalStorage<{ institutionId: string; tx: Tx }>
const batchHolder = globalThis as { __campusosBatch?: Batch }
const batch: Batch = (batchHolder.__campusosBatch ??= new AsyncLocalStorage())

/**
 * Runs `fn` in a transaction scoped to one institution. RLS policies read
 * `app.institution_id`, so every tenant query must go through here.
 *
 * Inside withTenantBatch it joins the batch's transaction as a savepoint
 * instead, so that a file of rows written through the module's own operations
 * commits, or is rolled back, as one.
 */
export function withTenant<T>(
  institutionId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const outer = batch.getStore()
  if (outer) {
    if (outer.institutionId !== institutionId) {
      return Promise.reject(new Error('a batch cannot reach another institution'))
    }
    return outer.tx.transaction(fn)
  }
  return db.transaction(async (tx) => {
    // set_config, not `SET LOCAL` -- SET does not take bind parameters, so the
    // interpolated form would be injectable. Third arg `true` makes it
    // transaction-local: a session-level set would leak this tenant to the
    // next request that reuses the pooled connection.
    await tx.execute(
      sql`select set_config('app.institution_id', ${institutionId}, true)`,
    )
    return fn(tx)
  })
}

/**
 * For `./assistant` only: one read-only repeatable-read transaction in which
 * every `withTenant` joins as a savepoint (`withAssistantRead`). An existing
 * batch is refused: a read must not run inside a writer's transaction.
 */
export function readOnlyBatch<T>(institutionId: string, statementTimeoutMs: number, run: () => Promise<T>): Promise<T> {
  if (batch.getStore()) return Promise.reject(new Error('an assistant read cannot start inside an outer transaction'))
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.institution_id', ${institutionId}, true),
      set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`)
    return batch.run({ institutionId, tx }, run)
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}

/** Runs one step of a batch in its own savepoint: a step that fails leaves no trace. */
export type BatchStep = <R>(run: () => Promise<R>) => Promise<R>

/**
 * One transaction for many operations, for a CSV import.
 *
 * Every withTenant reached from `fn` -- the module's ordinary create and update
 * operations, with all their checks -- joins this transaction, and each
 * `step` gets a savepoint of its own, so a bad row is rolled back alone and
 * the rows after it still see what the rows before it wrote. Throw from `fn`
 * to roll the whole batch back: that is how a dry run leaves nothing behind.
 *
 * Steps run one at a time. Two at once would interleave savepoints on the
 * same connection.
 */
export function withTenantBatch<T>(
  institutionId: string,
  fn: (step: BatchStep) => Promise<T>,
): Promise<T> {
  if (batch.getStore()) return Promise.reject(new Error('a batch cannot start inside another'))
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.institution_id', ${institutionId}, true)`,
    )
    const step: BatchStep = (run) =>
      tx.transaction((savepoint) => batch.run({ institutionId, tx: savepoint }, run))
    return batch.run({ institutionId, tx }, () => fn(step))
  })
}
