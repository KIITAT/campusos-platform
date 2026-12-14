import { sql } from 'drizzle-orm'
import * as wf from '@campusos/db/workflow'
import { notify } from '@campusos/module-notices/api'
import { formatPaise } from '@campusos/money'
import type { Tx } from './core'

/**
 * One pass of the job `approvals.tick` (decision 538), in an institution's own
 * transaction: tell approvers that a request waits, escalate the steps that are
 * overdue, tell requesters how it ended. Each part takes at most 500 requests,
 * oldest first. The texts name the document and the amount, never a person, a
 * title or a note (decision 541): a notification outlives the request.
 */
export async function tick(tx: Tx): Promise<{ notified: number; escalated: number; closed: number }> {
  const inst = (await tx.execute<{ i: string }>(sql`select current_setting('app.institution_id') as i`)).rows[0]!.i
  const labels = new Map<string, string>()
  const labelOf = async (type: string) => {
    if (!labels.has(type)) labels.set(type, (await wf.docType(tx, type)).label)
    return labels.get(type)!
  }
  let notified = 0
  let escalated = 0
  let closed = 0

  for (const req of await wf.dueForNotice(tx)) {
    const people = await wf.eligiblePeople(tx, req, req.step)
    const of = req.amountPaise > 0 ? ` of ${formatPaise(req.amountPaise)}` : ''
    if (people.length > 0) {
      await notify(tx, inst, {
        userIds: people, moduleId: 'approvals', title: 'Approval waiting', link: req.link,
        body: `${await labelOf(req.docType)}${of} waits for your approval (step ${req.step} of ${req.steps.length}).`,
      })
    }
    await wf.markNotified(tx, req.id, 'notified_step', req.step)
    notified++
  }

  for (const req of await wf.dueForEscalation(tx)) {
    const def = req.steps[req.step - 1]!
    const people = (await tx.execute<{ id: string }>(sql`
      select id from users where role = ${def.escalateToRole ?? 'institution_admin'} and erased_at is null and id <> ${req.creatorId}`)).rows.map((r) => r.id)
    if (people.length > 0) {
      await notify(tx, inst, {
        userIds: people, moduleId: 'approvals', title: 'Approval overdue', link: req.link,
        body: `${await labelOf(req.docType)} has waited more than ${def.slaHours} hours at step ${req.step} of ${req.steps.length}.`,
      })
    }
    await wf.markNotified(tx, req.id, 'escalated_step', req.step)
    escalated++
  }

  for (const req of await wf.closedUnnoticed(tx)) {
    const label = await labelOf(req.docType)
    const refused = req.status === 'rejected'
    await notify(tx, inst, {
      userIds: [req.creatorId], moduleId: 'approvals', link: req.link,
      title: refused ? 'Refused' : 'Approved',
      body: refused ? `${label} was refused. Open it to see why.` : `${label} was approved.`,
    })
    await wf.markClosedNotified(tx, req.id)
    closed++
  }
  return { notified, escalated, closed }
}
