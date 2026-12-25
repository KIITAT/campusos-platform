import type { PluginJob } from '@campusos/module-framework'
import { tick } from './api'

export const jobs: PluginJob[] = [
  { kind: 'meetings.tick', roles: ['institution_admin', 'super_admin'], everyMinutes: 5, run: (actor, tx) => tick(tx, actor.institutionId!) },
]
