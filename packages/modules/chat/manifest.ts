import { MEMBERS, STAFF, type ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'chat',
  name: 'Chat',
  description: 'Conversations between staff, and between parents and teachers.',
  version: '0.1.0',
  alwaysEnabled: false,
  dependsOn: ['notices'],
  softDependsOn: ['parents', 'documents'],
  pricing: { model: 'not_priced_yet', priceINR: null },
  rolesWithAccess: [...MEMBERS],
  navEntries: [{ label: 'Chat', href: '/m/chat', roles: [...STAFF, 'parent'] }],
  routeRoles: true,
  apiBasePath: '/api/v1/modules/chat',
}
