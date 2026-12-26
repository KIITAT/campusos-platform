import type { ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'learning',
  name: 'Learning',
  description:
    'Homework and the class diary for classes, and training for staff: who must do it, by when, and who did it. Marks stay in Examinations.',
  version: '0.6.0',
  alwaysEnabled: false,
  dependsOn: ['academic', 'notices'],
  softDependsOn: ['hr', 'documents'],
  pricing: { model: 'not_priced_yet', priceINR: null },

  rolesWithAccess: ['super_admin', 'institution_admin', 'hod', 'faculty', 'accounts_staff', 'library_staff', 'hostel_staff', 'student', 'parent'],

  navEntries: [
    { label: 'Homework', href: '/m/learning', roles: ['institution_admin', 'super_admin', 'hod', 'faculty'] },
    { label: 'Material', href: '/m/learning/material', roles: ['institution_admin', 'super_admin', 'hod', 'faculty', 'student'] },
    { label: 'Files', href: '/m/learning/files', roles: ['institution_admin', 'super_admin'] },
    { label: 'Training', href: '/m/learning/training/manage', roles: ['institution_admin', 'super_admin'] },
    { label: 'My training', href: '/m/learning/training', roles: ['institution_admin', 'hod', 'faculty', 'accounts_staff', 'library_staff', 'hostel_staff'] },
    { label: 'My homework', href: '/m/learning/me', roles: ['student'] },
  ],

  routeRoles: true,
  apiBasePath: '/api/v1/modules/learning',
}
