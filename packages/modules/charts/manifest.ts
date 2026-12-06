import type { ModuleManifest } from '@campusos/module-framework'
import { CHART_ROLES } from '@campusos/module-framework/chart-datasets'

/**
 * Charts (P2-27): saved chart recipes over the aggregate datasets the other modules declare. Optional: a fresh
 * install starts disabled. The builder, the saved-chart API and the dashboard pins live in the web host;
 * this module owns the tables, the erasure hooks and the two read-only pages the desktop shows.
 */
export const manifest: ModuleManifest = {
  id: 'charts',
  name: 'Charts',
  description: 'Build, save, share and export charts from the institution\'s own figures.',
  version: '0.1.0',
  alwaysEnabled: false,
  dependsOn: [],
  pricing: { model: 'not_priced_yet', priceINR: null },
  rolesWithAccess: [...CHART_ROLES],
  navEntries: [{ label: 'Charts', href: '/m/charts', roles: [...CHART_ROLES] }],
  routeRoles: true,
  apiBasePath: '/api/v1/modules/charts',
}
