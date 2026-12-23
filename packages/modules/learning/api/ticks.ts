import { sql } from 'drizzle-orm'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { LearnError, loadPost, noPost, notYourClass, teachesTarget, tenantOf, who, type Actor } from './core'
import { learnKeys } from '../schema'
import { rosterOn, type TickState } from './read'
import { ticksSchema } from './schemas'

/** Saves the ticks a page changed. A stored state that is neither what the page loaded nor what it wants is a conflict. */
export async function saveTicks(actor: Actor, input: unknown): Promise<{ id: string; notice: string }> {
  const data = ticksSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { value } = await withIdempotencyKey(
      tx,
      learnKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'ticks', key: actor.idempotencyKey, request: data },
      async () => {
        // The lock on the post makes two saves take turns, also where no tick row exists yet.
        const post = await loadPost(tx, data.postId, true)
        if (!(await teachesTarget(tx, actor, post.target))) throw notYourClass()
        if (post.withdrawnAt) throw new LearnError(409, 'withdrawn', 'This was withdrawn and cannot be changed.')
        if (post.kind !== 'homework') throw noPost()
        const inClass = new Set((await rosterOn(tx, post)).map((p) => p.studentId))
        if (data.rows.some((r) => !inClass.has(r.studentId))) throw new LearnError(404, 'not_in_class', 'A listed student is not in this class.')
        const found = await tx.execute<{ student_id: string; state: TickState }>(sql`select student_id, state from learn_ticks where post_id = ${post.id} for update`)
        const stored = new Map(found.rows.map((r) => [r.student_id, r.state]))
        const changed = { done: 0, not_done: 0, excused: 0, cleared: 0 }
        for (const row of data.rows) {
          const now = stored.get(row.studentId)
          if (row.state === now) continue
          if (row.wasState !== now) throw new LearnError(409, 'stale_ticks', 'A tick changed since you opened this list. Reload the page and enter it again.')
          if (row.state) {
            await tx.execute(sql`insert into learn_ticks (institution_id, post_id, student_id, state, marked_by)
              values (${tenant}, ${post.id}, ${row.studentId}, ${row.state}, ${actor.id})
              on conflict (post_id, student_id) do update set state = excluded.state, marked_by = excluded.marked_by, marked_at = now()`)
            stored.set(row.studentId, row.state)
          } else {
            await tx.execute(sql`delete from learn_ticks where post_id = ${post.id} and student_id = ${row.studentId}`)
            stored.delete(row.studentId)
          }
          changed[row.state ?? 'cleared']++
        }
        const count = Object.values(changed).reduce((a, b) => a + b, 0)
        // No student id: the trail outlives the 400 days the ticks are kept (D2744).
        if (count > 0) await audit(tx, { ...who(actor, tenant), action: 'learning.ticked', entity: 'learn_posts', entityId: post.id, reason: 'homework ticked', detail: changed })
        return { id: post.id, notice: count === 0 ? 'No tick changed.' : `Saved for ${count} ${count === 1 ? 'student' : 'students'}.` }
      },
      async (id) => ({ id, notice: 'Saved.' }),
    )
    return value
  })
}
