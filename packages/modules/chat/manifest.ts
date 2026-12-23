import { ADMIN, MEMBERS, STAFF, type ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'chat',
  name: 'Chat',
  description: 'Conversations between staff, and between parents and teachers.',
  version: '0.2.1',
  alwaysEnabled: false,
  dependsOn: ['notices'],
  softDependsOn: ['parents', 'documents'],
  pricing: { model: 'not_priced_yet', priceINR: null },
  rolesWithAccess: [...MEMBERS],
  navEntries: [
    { label: 'Chat', href: '/m/chat', roles: [...STAFF, 'parent'] },
    { label: 'Chat review', href: '/m/chat/review', roles: [...ADMIN] },
    { label: 'Chat retention', href: '/m/chat/settings', roles: [...ADMIN] },
  ],
  routeRoles: true,
  apiBasePath: '/api/v1/modules/chat',
}
