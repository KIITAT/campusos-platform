import { ADMIN, MEMBERS, type ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'meetings',
  name: 'Meetings',
  description: 'Online classes and meetings through your own Zoom, Google Meet or Teams.',
  version: '0.3.1',
  alwaysEnabled: false,
  dependsOn: ['academic', 'notices'],
  softDependsOn: ['parents'],
  pricing: { model: 'not_priced_yet', priceINR: null },
  rolesWithAccess: [...MEMBERS],
  navEntries: [
    { label: 'Meetings', href: '/m/meetings', roles: [...MEMBERS] },
    { label: 'Meeting settings', href: '/m/meetings/settings', roles: [...ADMIN] },
  ],
  routeRoles: true,
  apiBasePath: '/api/v1/modules/meetings',
}
