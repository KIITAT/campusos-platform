import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { PluginActor, Role } from '@campusos/module-framework'

type Owner = { connect(): Promise<void>; query(q: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void>; on(e: string, f: (m: { channel: string; payload?: string }) => void): void }
/** An owner-role connection for set-up that the app role may not do (and for LISTEN). */
export async function ownerClient(): Promise<Owner> {
  const { Client } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as { Client: new (o: { connectionString?: string }) => Owner }
  const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await c.connect()
  return c
}

const tenants: string[] = []
/** Delete the institutions a test created (cascades to every chat table). */
export async function cleanup() {
  if (tenants.length === 0) return
  const { authDb, institutions } = await import('@campusos/db')
  const { inArray } = await import('drizzle-orm')
  await authDb.delete(institutions).where(inArray(institutions.id, tenants))
}

/** A college with one user per role the tests need; every actor is a real `users` row. */
export async function college(roles: Role[] = ['institution_admin', 'faculty', 'faculty', 'student', 'parent', 'parent']) {
  const { authDb, institutions, users } = await import('@campusos/db')
  const slug = `chat-test-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ name: 'Test college', slug }).returning()
  const id = institution!.id
  tenants.push(id)
  const people = await authDb.insert(users).values(roles.map((role, index) => ({ institutionId: id, role, email: `${index}@${slug}.test`, name: `User ${index}` }))).returning()
  const actor = (index: number): PluginActor => ({ ...people[index]!, institutionId: id })
  return { id, slug, actor, people }
}
