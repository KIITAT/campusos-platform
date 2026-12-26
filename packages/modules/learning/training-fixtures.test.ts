import { ownerClient, type company } from './fixtures.test'

export type Co = Awaited<ReturnType<typeof company>>

/** One statement as the owner, past the row security; the rows it returns. */
export async function rows(text: string, values: unknown[] = []) {
  const owner = await ownerClient()
  try {
    return (await owner.query(text, values)).rows
  } finally {
    await owner.end()
  }
}

/** The institution's day, `offset` days from now. */
export async function today(c: Co, offset = 0): Promise<string> {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  return withTenant(c.id, async (tx) => (await tx.execute(sql`select (public.campusos_today() + ${offset}::int)::text as day`)).rows[0]!.day as string)
}

/** Many staff logins without a staff record. */
export const addPeople = (c: Co, n: number) => rows(`insert into users (id, institution_id, role, email, name)
  select gen_random_uuid()::text, $1, 'faculty', 'p' || g || '@' || $2 || '.test', 'Zed ' || lpad(g::text, 5, '0') from generate_series(1, $3) g`, [c.id, c.slug, n])
