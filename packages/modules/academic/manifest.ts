import type { ModuleManifest } from '@campusos/module-framework'
import { aiTools } from './ai-tools'

/**
 * Bundled base, not a paid add-on -- but structured as an ordinary module so
 * "what if we bundle differently later" stays a config change rather than a
 * refactor. alwaysEnabled means the entitlement table is never consulted for
 * it, so it needs no row per institution.
 */
export const manifest: ModuleManifest = {
  id: 'academic',
  name: 'Academic Core',
  description:
    'Departments, programmes, courses, terms, cohorts, rooms and the weekly timetable.',
  version: '0.21.0',
  alwaysEnabled: true,
  dependsOn: [],
  pricing: { model: 'included_in_base', priceINR: null },

  rolesWithAccess: [
    'super_admin',
    'institution_admin',
    'hod',
    'faculty',
    'student',
  ],

  navEntries: [
    {
      label: 'Timetable',
      href: '/m/academic',
      roles: ['super_admin', 'institution_admin', 'hod', 'faculty', 'student'],
    },
    {
      label: 'This week',
      href: '/m/academic/week',
      roles: ['super_admin', 'institution_admin', 'hod', 'faculty', 'student'],
    },
    {
      label: 'Structure',
      href: '/m/academic/structure',
      roles: ['super_admin', 'institution_admin', 'hod'],
    },
    {
      label: 'Cohorts',
      href: '/m/academic/cohorts',
      roles: ['super_admin', 'institution_admin', 'hod'],
    },
    {
      label: 'School promotion',
      href: '/m/academic/promotion',
      roles: ['super_admin', 'institution_admin'],
    },
    {
      label: 'Curriculum',
      href: '/m/academic/curriculum',
      roles: ['super_admin', 'institution_admin', 'hod'],
    },
    {
      label: 'Record',
      href: '/m/academic/record',
      roles: ['super_admin', 'institution_admin', 'hod', 'faculty', 'student'],
    },
  ],

  routeRoles: true,
  aiTools,

  apiBasePath: '/api/v1/modules/academic',

  // The desktop client's year selector (P2-23, W5): the terms, newest first.
  academicYears: { route: '/years' },
}
