import type { ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'parents',
  name: 'Parent Portal',
  description:
    'A read-only lens for parents across whichever modules an institution has enabled: homework, attendance, results, fees, library and hostel. Owns the verified parent-student link and which child a guardian invitation is for; every figure it shows is read through the owning module.',
  version: '0.64.0',
  alwaysEnabled: false,
  dependsOn: ['academic'],
  // Everything the portal shows degrades: a section simply does not appear.
  softDependsOn: ['attendance', 'examinations', 'fees', 'library', 'hostel', 'learning'],
  pricing: { model: 'not_priced_yet', priceINR: null },

  rolesWithAccess: ['super_admin', 'institution_admin', 'parent', 'student'],

  navEntries: [
    { label: 'My children', href: '/m/parents', roles: ['parent'] },
    { label: 'Guardian access', href: '/m/parents/access', roles: ['student'] },
    { label: 'Parent links', href: '/m/parents/links', roles: ['institution_admin', 'super_admin'] },
    { label: 'Guardians', href: '/m/parents/guardians', roles: ['institution_admin', 'super_admin'] },
  ],

  routeRoles: true,
  apiBasePath: '/api/v1/modules/parents',
}
