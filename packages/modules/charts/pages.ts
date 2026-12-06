import type { PluginPage } from '@campusos/module-framework'
import { CHART_ROLES } from '@campusos/module-framework/chart-datasets'

/**
 * The two pages the module owns (P2-27 b1.14). The builder itself is a web host page at /charts; the desktop
 * shows these read-only server-driven pages (c.01), which the web host fills from the saved charts. Both are
 * hidden from the Flutter catalog by the host.
 */
const roles = [...CHART_ROLES]

export const pages: PluginPage[] = [
  {
    path: '/', title: 'Charts', menu: 'Charts', roles,
    load: async () => ({}),
    sections: () => [{ kind: 'shortcuts', title: 'Chart builder', items: [{ label: 'Open chart builder', href: '/charts', description: 'Build, save, share and export charts' }] }],
  },
  { path: '/view', title: 'Chart', roles, load: async () => ({}), sections: () => [] },
]
