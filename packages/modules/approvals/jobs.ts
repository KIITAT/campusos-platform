import type { PluginJob } from '@campusos/module-framework'
import { tick } from './api/tick'

/**
 * Tell approvers that a request waits, escalate overdue steps, tell requesters
 * how it ended (decision 538). Five minutes bounds how late any of it is.
 */
export const jobs: PluginJob[] = [{
  kind: 'approvals.tick',
  roles: ['institution_admin', 'accounts_staff', 'super_admin'],
  everyMinutes: 5,
  run: async (_actor, tx) => tick(tx),
}]
