import { audit } from '@campusos/db'
import type { PluginJob } from '@campusos/module-framework'
import { expirePoints, expireTableOrders, postPending } from './api'

/** The posting queue every five minutes, and the daily inactivity expiry of loyalty points (D1523, D1548). */
export const jobs: PluginJob[] = [
  {
    kind: 'pos.post-pending',
    roles: ['institution_admin', 'super_admin'],
    everyMinutes: 5,
    run: async (actor, tx) => {
      const tenant = actor.institutionId!
      const posted = await postPending(tx, tenant)
      if (posted > 0) await audit(tx, { institutionId: tenant, actorId: actor.id, moduleId: 'pos', action: 'pos.posting_posted', entity: 'institution', entityId: tenant, reason: 'Scheduled posting', detail: { posted } })
      return { posted }
    },
  },
  {
    kind: 'pos.table-orders-expire',
    roles: ['institution_admin', 'super_admin'],
    everyMinutes: 5,
    run: async (actor, tx) => ({ expired: await expireTableOrders(tx, actor.institutionId!) }),
  },
  {
    kind: 'pos.expire-points',
    roles: ['institution_admin', 'super_admin'],
    daily: true,
    run: async (actor, tx) => ({ expired: await expirePoints(tx, actor.institutionId!) }),
  },
]
