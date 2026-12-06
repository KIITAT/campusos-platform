import type { ChartDataset } from '@campusos/module-framework/chart-datasets'

/** The HR chart dataset (P2-27 b1.08): a declaration only; the loader lives in chart-data.ts. */
export const chartDatasets: readonly ChartDataset[] = [
  {
    id: 'hr:active-staff', version: 1, label: 'Active staff counts', roles: ['institution_admin', 'super_admin', 'accounts_staff'],
    scope: 'institution', shareable: true,
    fields: [
      { key: 'employment', label: 'Employment', unit: 'text', kind: 'dimension' },
      { key: 'staff', label: 'Staff', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
    ],
    filters: [], required: [], rowCap: 20, anchor: '/staff',
  },
]
