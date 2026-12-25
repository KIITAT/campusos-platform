import type { ModuleManifest } from '@campusos/module-framework'

/**
 * Registration, kept apart from the academic core on purpose.
 *
 * The core says what exists -- programmes, courses, terms, offerings. This says
 * what happened: who registered for what, when the window was open, who was
 * waitlisted behind whom, and who dropped on which day. An institution that
 * registers students on paper can leave it uninstalled and still keep a
 * timetable, and an institution that wants it does not have to take a change to
 * the bundled base to get it.
 *
 * The separation also keeps the add/drop record honest. Every change is an
 * event with a date on it, because the fee proration in Student Financials is
 * keyed to the day a course was dropped, not to the fact that it no longer
 * appears on a list.
 *
 * Since P1-07a it writes one academic table, section membership, and only for sections an administrator has marked to follow registration.
 */
export const manifest: ModuleManifest = {
  id: 'enrollment',
  name: 'Enrollment',
  description:
    'Registration windows, prerequisite checking, seat limits and waitlists, and add/drop with a dated event for every change.',
  version: '0.21.0',
  alwaysEnabled: false,
  dependsOn: ['academic'],
  pricing: { model: 'not_priced_yet', priceINR: null },

  rolesWithAccess: [
    'super_admin',
    'institution_admin',
    'hod',
    'faculty',
    'student',
  ],

  navEntries: [
    {
      label: 'Registration',
      href: '/m/enrollment',
      roles: ['super_admin', 'student', 'institution_admin', 'hod'],
    },
    {
      label: 'Roster',
      href: '/m/enrollment/roster',
      roles: ['super_admin', 'institution_admin', 'hod', 'faculty'],
    },
    {
      label: 'Credit limits',
      href: '/m/enrollment/credit-limits',
      roles: ['super_admin', 'institution_admin'],
    },
    {
      label: 'Seats',
      href: '/m/enrollment/seats',
      roles: ['super_admin', 'institution_admin', 'hod'],
    },
  ],

  routeRoles: true,
  apiBasePath: '/api/v1/modules/enrollment',
}
