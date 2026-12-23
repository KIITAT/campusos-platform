import type { ModuleManifest } from '@campusos/module-framework'
import { aiTools } from './ai-tools'
import { chartDatasets } from './chart-datasets'

export const manifest: ModuleManifest = {
  id: 'library',
  name: 'Library',
  description:
    'Catalogue of titles and physical copies, issue and return at the desk, overdue fines with configurable rules, and a borrowing status view for students.',
  version: '0.37.0',
  alwaysEnabled: false,
  dependsOn: ['academic', 'notices'],
  /**
   * finance, softly: a settled fine is posted when the institution keeps books
   * and simply taken when it does not. A library that refuses five rupees
   * because nobody bought the ledger is a library that has stopped working.
   */
  softDependsOn: ['finance', 'fees', 'attendance'],
  pricing: { model: 'not_priced_yet', priceINR: null },

  rolesWithAccess: [
    'super_admin',
    'institution_admin',
    'library_staff',
    'hod',
    'faculty',
    'student',
  ],

  navEntries: [
    { label: 'Library desk', href: '/m/library', roles: ['super_admin', 'institution_admin', 'library_staff'] },
    { label: 'Catalogue', href: '/m/library/catalogue', roles: ['super_admin', 'institution_admin', 'library_staff', 'faculty', 'student'] },
    { label: 'Door code', href: '/m/library/door', roles: ['super_admin', 'institution_admin', 'library_staff'] },
    { label: 'Inside now', href: '/m/library/inside', roles: ['super_admin', 'institution_admin', 'library_staff'] },
    { label: 'Overdue', href: '/m/library/overdue', roles: ['super_admin', 'institution_admin', 'library_staff'] },
    { label: 'My library', href: '/m/library/me', roles: ['student', 'faculty'] },
  ],

  routeRoles: true,
  aiTools,
  chartDatasets,
  apiBasePath: '/api/v1/modules/library',
}
