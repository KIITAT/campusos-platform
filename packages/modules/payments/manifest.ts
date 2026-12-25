import { type ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'payments',
  name: 'Online payments',
  description: "Take payments through the institution's own gateway account: the money goes from the payer to the gateway to the institution's bank.",
  version: '0.1.0',
  // The module is the feature flag (D2601).
  alwaysEnabled: false,
  dependsOn: ['finance', 'notices'],
  softDependsOn: ['academic', 'fees', 'parents'],
  pricing: { model: 'not_priced_yet', priceINR: null },
  rolesWithAccess: ['super_admin', 'institution_admin', 'accounts_staff', 'student', 'parent'],
  navEntries: [],
  routeRoles: true,
  apiBasePath: '/api/v1/modules/payments',
}
