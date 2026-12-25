import { sql } from 'drizzle-orm'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { LearnError, fieldError, loadPost, notYourClass, parseTarget, safeLink, sectionOf, spaceFor, targetText, teachesTarget, tenantOf, who, zoneChoices, type Actor, type Tx } from './core'
import { alertClass, alertMoved, forgetAlerts, pupils } from './alerts'
import { learnKeys } from '../schema'
import { postSchema, updatePostSchema, withdrawSchema } from './schemas'
import { assertZone, instant, localInput } from './time'

type Result = { id: string; notice: string }

/** `UTC` or a named zone: an offset such as +05:30 knows no summer time and is not offered by the form. */ // locale-ok: a comment, not a value
function zone(name: string): string {
  try {
    if (name === 'UTC' || /^[A-Za-z]+\//.test(name)) return assertZone(name)
  } catch {
    // refused below
  }
  throw fieldError('timeZone', 'Choose a time zone from the list.')
}

const YEAR = 366 * 86_400_000

/** The due instant, to the minute: what the form shows and sends back. A date that does not exist is not moved on. */
export function dueInstant(value: string, timeZone: string, field = 'dueAt'): Date {
  const [y, mo, d, h, mi] = value.split(/\D+/, 5).map(Number) as [number, number, number, number, number]
  const exists = new Date(Date.UTC(y, mo - 1, d, h, mi)).toISOString().slice(0, 16) === value.slice(0, 16)
  const at = exists ? instant(value, timeZone).getTime() : Number.NaN
  if (Number.isNaN(at)) throw fieldError(field, 'That date or time does not exist.')
  if (at > Date.now() + YEAR) throw fieldError(field, 'Choose a time within a year.')
  return new Date(Math.floor(at / 60_000) * 60_000)
}

/** Homework has a due time, a diary entry has none. */
function dueRule(kind: 'homework' | 'diary', dueAt: string | undefined) {
  if (kind === 'homework' && !dueAt) throw new LearnError(400, 'due_required', 'Homework needs a due time.')
  if (kind === 'diary' && dueAt) throw new LearnError(400, 'due_not_allowed', 'A diary entry has no due time.')
}

/** Work is handed in for homework only, and a last time to hand in belongs to work that is. */
function acceptsRule(kind: 'homework' | 'diary', accepts: string, cutoffAt: string | undefined) {
  if (kind === 'diary' && accepts !== 'none') throw fieldError('accepts', 'Nothing is handed in for a diary entry.')
  if (cutoffAt && accepts === 'none') throw fieldError('cutoffAt', 'Set a last time only when work is handed in here.')
}

const notBeforeDue = (cutoffAt: Date | null, dueAt: Date | null) => {
  if (cutoffAt && dueAt && cutoffAt < dueAt) throw new LearnError(400, 'cutoff_before_due', 'The last time to hand in must not be before the due time.')
}

/** The lesson day lies within 366 days of today: a wrong year would hide the post and move its purge. */
function dayRule(forDate: string) {
  if (!(Math.abs(Date.parse(forDate) - Date.now()) <= YEAR)) throw fieldError('forDate', 'Choose a day within a year.')
}

const posted = (id: string, kind: string, empty = false): Result => ({
  id,
  notice: `${kind === 'diary' ? 'Diary entry posted.' : 'Homework posted.'}${empty ? ' No pupil is in this class on that day, so nobody can see it.' : ''}`,
})
const named = (kind: string) => (kind === 'diary' ? 'diary entry' : 'homework')

export async function createPost(actor: Actor, input: unknown): Promise<Result> {
  const data = postSchema.parse(input)
  const tenant = tenantOf(actor)
  const timeZone = zone(data.timeZone)
  const link = data.link ? safeLink(data.link) : null
  const target = parseTarget(data.target)
  return withTenant(tenant, async (tx) => {
    const { value } = await withIdempotencyKey(
      tx,
      learnKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'post', key: actor.idempotencyKey, request: data },
      async () => {
        const sectionId = await sectionOf(tx, target)
        if (!(await teachesTarget(tx, actor, target))) throw notYourClass()
        dueRule(data.kind, data.dueAt)
        dayRule(data.forDate)
        const dueAt = data.dueAt ? dueInstant(data.dueAt, timeZone) : null
        if (dueAt && dueAt.getTime() <= Date.now()) throw fieldError('dueAt', 'The due time has already passed.')
        if (dueAt && localInput(dueAt, timeZone).slice(0, 10) < data.forDate) throw fieldError('dueAt', 'The due time cannot be before the lesson day.')
        const accepts = data.accepts ?? 'none'
        acceptsRule(data.kind, accepts, data.cutoffAt)
        const cutoffAt = data.cutoffAt ? dueInstant(data.cutoffAt, timeZone, 'cutoffAt') : null
        notBeforeDue(cutoffAt, dueAt)
        const spaceId = await spaceFor(tx, actor, target)
        const made = await tx.execute<{ id: string }>(sql`
          insert into learn_posts (institution_id, space_id, kind, title, body, link_url, for_date, due_at, time_zone, created_by, accepts, cutoff_at)
          values (${tenant}, ${spaceId}, ${data.kind}, ${data.title}, ${data.body}, ${link}, ${data.forDate}, ${dueAt?.toISOString() ?? null}, ${timeZone}, ${actor.id}, ${accepts}, ${cutoffAt?.toISOString() ?? null})
          returning id`)
        const id = made.rows[0]!.id
        await audit(tx, {
          ...who(actor, tenant), action: 'learning.posted', entity: 'learn_posts', entityId: id, reason: `${named(data.kind)} posted`,
          detail: { kind: data.kind, target: targetText(target), forDate: data.forDate, dueAt: dueAt?.toISOString() ?? null, accepts, cutoffAt: cutoffAt?.toISOString() ?? null },
        })
        if (data.kind === 'homework') await alertClass(tx, tenant, sectionId, data.forDate)
        // A promoted section is still offered through its course: say that nobody is there, and post all the same.
        const there = await tx.execute(sql`select 1 from (${pupils(sectionId, data.forDate)}) p limit 1`)
        return posted(id, data.kind, there.rows.length === 0)
      },
      async (id) => posted(id, data.kind),
    )
    return value
  })
}

/** The post, locked, for somebody who may change it. */
async function forChange(tx: Tx, actor: Actor, postId: string) {
  const post = await loadPost(tx, postId, true)
  if (!(await teachesTarget(tx, actor, post.target))) throw notYourClass()
  if (post.withdrawnAt) throw new LearnError(409, 'withdrawn', 'This was withdrawn and cannot be changed.')
  return post
}

export async function updatePost(actor: Actor, input: unknown): Promise<Result> {
  const data = updatePostSchema.parse(input)
  const tenant = tenantOf(actor)
  const link = data.link ? safeLink(data.link) : null
  return withTenant(tenant, async (tx) => {
    const post = await forChange(tx, actor, data.postId)
    if (post.revision !== data.revision) throw new LearnError(409, 'changed_since', 'Someone changed this since you opened it. Reload the page.')
    dueRule(post.kind, data.dueAt)
    let dueAt = post.dueAt
    // The same wall-clock minute as stored is no change, also in the hour a clock repeats.
    if (data.dueAt && post.dueAt && data.dueAt !== localInput(post.dueAt, post.timeZone)) {
      dueAt = dueInstant(data.dueAt, post.timeZone)
      if (dueAt < post.dueAt) throw new LearnError(409, 'due_only_later', 'The due time can only move later. Withdraw this and post it again to make it earlier.')
    }
    const accepts = data.accepts ?? post.accepts
    acceptsRule(post.kind, accepts, data.cutoffAt)
    // The post is locked, so no hand-in can arrive between this count and the change.
    if (post.accepts !== 'none' && accepts === 'none'
      && (await tx.execute(sql`select 1 from learn_submissions where post_id = ${post.id} limit 1`)).rows.length > 0) {
      throw new LearnError(409, 'has_hand_ins', 'Work has already been handed in.')
    }
    // The form always says whether work is handed in. A correction that does not say leaves the last time alone.
    let cutoffAt: Date | null = data.accepts === undefined && data.cutoffAt === undefined ? post.cutoffAt : null
    if (data.cutoffAt) {
      const unchanged = post.cutoffAt && data.cutoffAt === localInput(post.cutoffAt, post.timeZone)
      cutoffAt = unchanged ? post.cutoffAt : dueInstant(data.cutoffAt, post.timeZone, 'cutoffAt')
      // Set with the post, or when handing in is first turned on; after that it may only move later or go (D2747).
      if (post.accepts !== 'none' && (!post.cutoffAt || cutoffAt! < post.cutoffAt)) {
        throw new LearnError(409, 'cutoff_only_later', 'The last time to hand in can only move later or be removed.')
      }
    }
    notBeforeDue(cutoffAt, dueAt)
    await tx.execute(sql`update learn_posts set title = ${data.title}, body = ${data.body}, link_url = ${link}, due_at = ${dueAt?.toISOString() ?? null},
      accepts = ${accepts}, cutoff_at = ${cutoffAt?.toISOString() ?? null}
      where id = ${post.id}`)
    // Work that waits and was handed in by the new due time is no longer late (NEW-2262), as with more time for one
    // student. After the update above: the guard reads the post's due time.
    if (dueAt) {
      await tx.execute(sql`update learn_submissions set late = false where post_id = ${post.id}
        and late and returned_at is null and date_trunc('minute', handed_in_at) <= ${dueAt.toISOString()}`)
    }
    await audit(tx, {
      ...who(actor, tenant), action: 'learning.corrected', entity: 'learn_posts', entityId: post.id, reason: `${named(post.kind)} corrected`,
      detail: {
        old: { title: post.title, body: post.body, link: post.linkUrl, dueAt: post.dueAt?.toISOString() ?? null, accepts: post.accepts, cutoffAt: post.cutoffAt?.toISOString() ?? null },
        new: { title: data.title, body: data.body, link, dueAt: dueAt?.toISOString() ?? null, accepts, cutoffAt: cutoffAt?.toISOString() ?? null },
      },
    })
    if (dueAt && post.dueAt && dueAt.getTime() !== post.dueAt.getTime()) await alertMoved(tx, tenant, post.sectionId, post.forDate)
    return { id: post.id, notice: 'Saved.' }
  })
}

export async function withdrawPost(actor: Actor, input: unknown): Promise<Result> {
  const data = withdrawSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const post = await forChange(tx, actor, data.postId)
    await tx.execute(sql`update learn_posts set withdrawn_at = now(), withdrawn_by = ${actor.id}, withdraw_reason = ${data.reason} where id = ${post.id}`)
    await audit(tx, { ...who(actor, tenant), action: 'learning.withdrawn', entity: 'learn_posts', entityId: post.id, reason: data.reason })
    // Old homework resets nothing, or each withdrawal of one would let the class be messaged again.
    if (post.dueAt && post.dueAt.getTime() > Date.now()) await forgetAlerts(tx, post.sectionId, post.forDate)
    return { id: post.id, notice: 'Withdrawn.' }
  })
}

/** The zone to offer: this person's last post, else the institution's last, else the server's, else null (D2722). */
export async function zoneFor(tx: Tx, actor: Actor): Promise<string | null> {
  const found = await tx.execute<{ time_zone: string }>(
    sql`select time_zone from learn_posts order by (created_by is not distinct from ${actor.id}) desc, created_at desc limit 1`,
  )
  if (found.rows[0]) return found.rows[0].time_zone
  const server = process.env.CAMPUSOS_TIME_ZONE
  return server && (await zoneChoices(tx)).some((z) => z.value === server) ? server : null
}

