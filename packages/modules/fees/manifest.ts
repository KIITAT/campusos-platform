import type { ModuleManifest } from '@campusos/module-framework'
import { aiTools } from './ai-tools'
import { chartDatasets } from './chart-datasets'

export const manifest: ModuleManifest = {
  id: 'fees',
  name: 'Fees & Finance',
  description:
    'Fee structures per programme and term, scholarships and waivers, payment recording with manual reconciliation, receipts and defaulter reporting.',
  version: '0.51.0',
  alwaysEnabled: false,
  /**
   * finance, because every charge, payment, waiver and refund posts a balanced
   * journal entry as it happens. Fees kept its own running balance before and
   * it was never double entry; two sets of books that can disagree are worse
   * than one.
   */
  dependsOn: ['academic', 'finance', 'notices'],
  /**
   * enrollment, softly: scholarships and charges work without it, and what
   * cannot work without it is anything keyed to a course being dropped on a
   * particular day. A rule asking for a credit load at an institution that
   * keeps no registrations is reported as unassessable rather than assumed to
   * pass, and the drop sweep refuses outright rather than prorating against
   * numbers nobody has.
   */
  softDependsOn: ['enrollment'],
  pricing: { model: 'not_priced_yet', priceINR: null },
  chartDatasets,

  rolesWithAccess: [
    'super_admin',
    'institution_admin',
    'accounts_staff',
    'hod',
    'student',
  ],

  navEntries: [
    {
      label: 'Aid',
      href: '/m/fees/aid',
      roles: ['institution_admin', 'super_admin'],
    },
    { label: 'Fees', href: '/m/fees', roles: ['super_admin', 'institution_admin', 'accounts_staff'] },
    { label: 'Dues', href: '/m/fees/dues', roles: ['super_admin', 'institution_admin', 'accounts_staff'] },
    { label: 'Reconciliation', href: '/m/fees/reconciliation', roles: ['super_admin', 'institution_admin', 'accounts_staff'] },
    { label: 'My fees', href: '/m/fees/me', roles: ['student'] },
    { label: 'Pay fees', href: '/m/fees/transfer', roles: ['student'] },
    { label: 'Demand letter', href: '/m/fees/letter', roles: ['student'] },
    { label: 'Reported payments', href: '/m/fees/transfers', roles: ['super_admin', 'institution_admin', 'accounts_staff'] },
    { label: 'Bank statement', href: '/m/fees/statement', roles: ['super_admin', 'institution_admin', 'accounts_staff'] },
    { label: 'Receipt repairs', href: '/m/fees/receipt-repairs', roles: ['super_admin', 'institution_admin'] },
  ],

  routeRoles: true,
  aiTools,
  apiBasePath: '/api/v1/modules/fees',
}
