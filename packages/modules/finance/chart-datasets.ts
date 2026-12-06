import type { ChartDataset } from '@campusos/module-framework/chart-datasets'

/** The finance chart datasets (P2-27 b1.03): a declaration only, no query code (the loaders live in chart-data.ts). */
const OFFICE = ['institution_admin', 'super_admin', 'accounts_staff'] as const

export const chartDatasets: readonly ChartDataset[] = [
  {
    id: 'finance:cash-movement', version: 1, label: 'Cash and bank movement', roles: OFFICE, scope: 'institution', shareable: true,
    fields: [
      { key: 'month', label: 'Month', unit: 'month', kind: 'dimension' },
      { key: 'inPaise', label: 'Inflow', unit: 'paise', kind: 'measure', additive: true, nonNegative: true },
      { key: 'outPaise', label: 'Outflow', unit: 'paise', kind: 'measure', additive: true, nonNegative: true },
      { key: 'movementPaise', label: 'Movement', unit: 'paise', kind: 'measure', additive: true, nonNegative: true },
      { key: 'netPaise', label: 'Net', unit: 'paise', kind: 'measure', additive: true },
    ],
    filters: ['dateRange'], required: ['dateRange'], rowCap: 13, maxRangeDays: 366, anchor: '/trial-balance', ordered: 'month',
  },
  {
    id: 'finance:period-status', version: 1, label: 'Accounting period status', roles: OFFICE, scope: 'institution', shareable: true,
    fields: [
      { key: 'year', label: 'Year', unit: 'text', kind: 'dimension' },
      { key: 'month', label: 'Month', unit: 'text', kind: 'dimension' },
      { key: 'locked', label: 'Locked', unit: 'boolean', kind: 'measure' },
    ],
    filters: ['year', 'month'], required: ['year'], rowCap: 12, anchor: '/periods', ordered: 'month', toolId: 'finance_period',
  },
]
