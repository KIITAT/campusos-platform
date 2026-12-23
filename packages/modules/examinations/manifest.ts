import type { ModuleManifest } from '@campusos/module-framework'
import { chartDatasets } from './chart-datasets'

export const manifest: ModuleManifest = {
  id: 'examinations',
  name: 'Examinations & Grading',
  description:
    'Exam scheduling, marks entry with publish-locking, configurable grade scales and transcripts; the examination cycle -- enrolment, admit cards, backlog booking, semester grade reports, sealed question papers -- and statistics.',
  version: '0.53.0',
  alwaysEnabled: false,
  dependsOn: ['academic', 'notices'],
  softDependsOn: ['attendance', 'feedback', 'fees'],
  pricing: { model: 'not_priced_yet', priceINR: null },
  chartDatasets,

  rolesWithAccess: [
    'super_admin',
    'institution_admin',
    'hod',
    'faculty',
    'student',
    'parent',
  ],

  navEntries: [
    { label: 'Examinations', href: '/m/examinations', roles: ['super_admin', 'institution_admin', 'hod', 'faculty'] },
    { label: 'Exam cycle', href: '/m/examinations/cycle', roles: ['super_admin', 'institution_admin', 'hod'] },
    { label: 'Exam booking', href: '/m/examinations/booking', roles: ['student'] },
    { label: 'My results', href: '/m/examinations/me', roles: ['student'] },
    { label: 'My performance', href: '/m/examinations/performance', roles: ['student'] },
    { label: 'School report cards', href: '/m/examinations/report-cards', roles: ['super_admin', 'institution_admin', 'hod', 'faculty'] },
    { label: 'School report cards', href: '/m/examinations/my-report-cards', roles: ['student', 'parent'] },
    { label: 'Learning outcomes', href: '/m/examinations/outcomes', roles: ['super_admin', 'institution_admin', 'hod', 'faculty'] },
    { label: 'Grade scales', href: '/m/examinations/scales', roles: ['super_admin', 'institution_admin'] },
  ],

  routeRoles: true,
  apiBasePath: '/api/v1/modules/examinations',
}
