import type { ModuleManifest } from '@campusos/module-framework'
import { aiTools } from './ai-tools'
import { chartDatasets } from './chart-datasets'

export const manifest: ModuleManifest = {
  id: 'hostel',
  name: 'Hostel',
  description:
    'Blocks and rooms, allocation with occupancy limits, room-change and swap requests, a condition checklist, the mess (menus, plans, rebates, ratings), nightly roll call, leave records and the visitor register. Uses the Attendance module for scan-based roll call when it is enabled, and a manual register when it is not.',
  version: '0.35.1',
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
    { label: 'Hostel', href: '/m/hostel', roles: ['super_admin', 'institution_admin', 'hostel_staff'] },
    { label: 'Roll call', href: '/m/hostel/rollcall', roles: ['super_admin', 'institution_admin', 'hostel_staff'] },
    { label: 'Night attendance', href: '/m/hostel/night', roles: ['super_admin', 'institution_admin', 'hostel_staff'] },
    { label: 'Headcount', href: '/m/hostel/dashboard', roles: ['super_admin', 'institution_admin', 'hostel_staff'] },
    { label: 'Resident', href: '/m/hostel/resident', roles: ['super_admin', 'institution_admin', 'hostel_staff'] },
    { label: 'Room', href: '/m/hostel/room', roles: ['super_admin', 'institution_admin', 'hostel_staff'] },
    { label: 'Curfew cases', href: '/m/hostel/presence', roles: ['super_admin', 'institution_admin', 'hostel_staff'] },
    { label: 'Late stay', href: '/m/hostel/late-stay', roles: ['super_admin', 'institution_admin', 'hostel_staff', 'student'] },
    { label: 'Mess', href: '/m/hostel/mess', roles: ['super_admin', 'institution_admin', 'hostel_staff', 'student'] },
    { label: 'Room requests', href: '/m/hostel/requests', roles: ['super_admin', 'institution_admin', 'hostel_staff', 'student'] },
    { label: 'Wardens', href: '/m/hostel/wardens', roles: ['super_admin', 'institution_admin'] },
    { label: 'Visitors', href: '/m/hostel/visitors', roles: ['super_admin', 'institution_admin', 'hostel_staff'] },
    { label: 'Maintenance', href: '/m/hostel/tickets', roles: ['super_admin', 'institution_admin', 'hostel_staff', 'student'] },
    { label: 'Maintenance settings', href: '/m/hostel/ticket-settings', roles: ['super_admin', 'institution_admin'] },
    { label: 'My hostel', href: '/m/hostel/me', roles: ['student'] },
  ],

  routeRoles: true,
  aiTools,
  chartDatasets,
  apiBasePath: '/api/v1/modules/hostel',
}
