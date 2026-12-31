import { STAFF, ADMIN } from './api/core'
import type { ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'approvals',
  name: 'Approvals',
  description: 'One inbox for every approval: steps, delegation, deadlines and escalation, for any module that asks.',
  version: '0.1.1',
  // Reopening a fiscal year, paying a held-back payslip and the like need a
  // place where the second person decides, so this is always present.
  alwaysEnabled: true,
  dependsOn: ['notices'],
  pricing: { model: 'included_in_base', priceINR: null },
  rolesWithAccess: [...STAFF],
  navEntries: [
    { label: 'Approvals', href: '/m/approvals', roles: [...STAFF] },
    { label: 'Approval rules', href: '/m/approvals/rules', roles: [...ADMIN] },
    { label: 'Delegations', href: '/m/approvals/delegations', roles: [...STAFF] },
  ],
  routeRoles: true,
  apiBasePath: '/api/v1/modules/approvals',
}
