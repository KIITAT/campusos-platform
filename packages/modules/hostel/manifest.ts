import type { ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'hostel',
  name: 'Hostel',
  description:
    'Blocks and rooms, allocation with occupancy limits, room-change and swap requests, a condition checklist, the mess (menus, plans, rebates, ratings), nightly roll call, leave records and the visitor register. Uses the Attendance module for scan-based roll call when it is enabled, and a manual register when it is not.',
  version: '0.23.0',
  alwaysEnabled: false,
  dependsOn: ['academic', 'notices'],
  // Not a hard dependency: roll call degrades to a manual register without it.
  // fees, softly too: beds are charged to the fee account only where it runs.
  softDependsOn: ['attendance', 'fees', 'library'],
  pricing: { model: 'not_priced_yet', priceINR: null },

  rolesWithAccess: [
    'super_admin',
    'institution_admin',
    'hostel_staff',
    'student',
  ],

  navEntries: [
    { label: 'Hostel', href: '/m/hostel', roles: ['institution_admin', 'hostel_staff'] },
    { label: 'Roll call', href: '/m/hostel/rollcall', roles: ['institution_admin', 'hostel_staff'] },
    { label: 'Night attendance', href: '/m/hostel/night', roles: ['institution_admin', 'hostel_staff'] },
    { label: 'Headcount', href: '/m/hostel/dashboard', roles: ['institution_admin', 'hostel_staff'] },
    { label: 'Resident', href: '/m/hostel/resident', roles: ['institution_admin', 'hostel_staff'] },
    { label: 'Room', href: '/m/hostel/room', roles: ['institution_admin', 'hostel_staff'] },
    { label: 'Curfew cases', href: '/m/hostel/presence', roles: ['institution_admin', 'hostel_staff'] },
    { label: 'Late stay', href: '/m/hostel/late-stay', roles: ['institution_admin', 'hostel_staff', 'student'] },
    { label: 'Mess', href: '/m/hostel/mess', roles: ['institution_admin', 'hostel_staff', 'student'] },
    { label: 'Room requests', href: '/m/hostel/requests', roles: ['institution_admin', 'hostel_staff', 'student'] },
    { label: 'Wardens', href: '/m/hostel/wardens', roles: ['institution_admin'] },
    { label: 'Visitors', href: '/m/hostel/visitors', roles: ['institution_admin', 'hostel_staff'] },
    { label: 'My hostel', href: '/m/hostel/me', roles: ['student'] },
  ],

  routeRoles: true,
  apiBasePath: '/api/v1/modules/hostel',
}
