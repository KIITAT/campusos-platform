import type { ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'learning',
  name: 'Learning',
  description:
    'Homework and the class diary: a teacher posts, the class and its guardians see it, and the teacher ticks who did it. Marks stay in Examinations.',
  version: '0.1.0',
  alwaysEnabled: false,
  dependsOn: ['academic', 'notices'],
  softDependsOn: [],
  pricing: { model: 'not_priced_yet', priceINR: null },

  rolesWithAccess: ['super_admin', 'institution_admin', 'hod', 'faculty', 'student', 'parent'],

  navEntries: [
    { label: 'Homework', href: '/m/learning', roles: ['institution_admin', 'super_admin', 'hod', 'faculty'] },
    { label: 'My homework', href: '/m/learning/me', roles: ['student'] },
  ],

  routeRoles: true,
  apiBasePath: '/api/v1/modules/learning',
}
