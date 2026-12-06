import type { PluginJob } from '@campusos/module-framework'
import { consumeLibraryEvents } from './api/consume'
import { curfewSweep } from './api/curfew'
import { ticketSweep } from './api/ticket-escalation'

/**
 * The hostel's minute jobs (P2-22a). Each checks its own entitlement on the
 * job's transaction and does nothing for an institution without the module.
 */
const roles: PluginJob['roles'] = ['institution_admin', 'super_admin', 'hostel_staff']

export const jobs: PluginJob[] = [
  {
    kind: 'hostel.consume-library-events',
    roles,
    everyMinutes: 1,
    run: async (actor, tx) => consumeLibraryEvents(tx, actor.institutionId!),
  },
  {
    kind: 'hostel.curfew-sweep',
    roles,
    everyMinutes: 1,
    run: async (actor, tx) => curfewSweep(tx, actor.institutionId!),
  },
  {
    // Maintenance tickets: escalate past their service time, flag the overdue at the top, close what nobody answered (P2-22c, D1385).
    kind: 'hostel.ticket-sweep',
    roles: ['institution_admin', 'super_admin'],
    everyMinutes: 5,
    run: async (actor, tx) => ticketSweep(tx, actor.institutionId!),
  },
]
