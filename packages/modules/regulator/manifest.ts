import { ADMIN, type ModuleManifest } from '@campusos/module-framework'

/**
 * Government returns (P3-01, P3-02): what an institution sends to a regulator, from the records it already keeps.
 *
 * A leaf module: nothing bundles it, so its readers (AISHE, NIRF, UDISE+, NAAC, the NAD files) never force a version
 * bump on another module. It holds the few statutory facts no other module has (gender, religion, disability,
 * nationality), the codes the portals issue, and the state of what was sent. Everything else it reads from
 * Academic, and, when they are installed, Examinations, Ceremonies, HR, Placement, Attendance and Finance.
 * It sends nothing to any government system: it builds the file or the table and the office uploads it.
 */
export const manifest: ModuleManifest = {
  id: 'regulator',
  name: 'Government returns',
  description:
    'Statutory facts, NAD marksheet and certificate files with ABC credits, and AISHE, NIRF, UDISE+ and NAAC tables built from the records the institution already keeps. Builds files for the office to upload; sends nothing itself.',
  version: '0.4.0',
  alwaysEnabled: false,
  dependsOn: ['academic'],
  softDependsOn: ['examinations', 'ceremonies', 'hr', 'placement', 'attendance', 'finance', 'parents', 'notices'],
  pricing: { model: 'not_priced_yet', priceINR: null },

  rolesWithAccess: [...ADMIN, 'student'],

  navEntries: [
    { label: 'Returns', href: '/m/regulator', roles: [...ADMIN] },
    { label: 'My statutory details', href: '/m/regulator/me', roles: ['student'] },
  ],

  routeRoles: true,
  apiBasePath: '/api/v1/modules/regulator',
}
