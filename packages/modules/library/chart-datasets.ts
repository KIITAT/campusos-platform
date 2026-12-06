import type { ChartDataset } from '@campusos/module-framework/chart-datasets'

/** The library chart datasets (P2-27 b1.07): declarations only; the loader lives in chart-data.ts. */
const DESK = ['institution_admin', 'super_admin', 'library_staff'] as const

export const chartDatasets: readonly ChartDataset[] = [
  {
    id: 'library:circulation', version: 1, label: 'Library circulation', roles: DESK, scope: 'institution', shareable: true,
    fields: [
      { key: 'day', label: 'Day', unit: 'date', kind: 'dimension' },
      { key: 'issued', label: 'Issued', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
      { key: 'returned', label: 'Returned', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
    ],
    filters: ['dateRange'], required: ['dateRange'], rowCap: 366, maxRangeDays: 366, anchor: '/loans', ordered: 'day',
  },
  {
    id: 'library:inside-now', version: 1, label: 'Library occupancy now', roles: DESK, scope: 'institution', shareable: true,
    fields: [{ key: 'inside', label: 'Inside now', unit: 'count', kind: 'measure' }],
    filters: [], required: [], rowCap: 1, anchor: '/occupancy', toolId: 'library_count',
  },
]
