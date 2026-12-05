import type { ChartDataset } from '@campusos/module-framework/chart-datasets'

/** The attendance chart dataset (P2-27 b1.05): a declaration only; the loader lives in chart-data.ts. */
export const chartDatasets: readonly ChartDataset[] = [
  {
    id: 'attendance:sessions-by-day', version: 1, label: 'Sessions opened', roles: ['institution_admin', 'super_admin', 'hod', 'faculty'],
    scope: 'assigned', shareable: false,
    fields: [
      { key: 'day', label: 'Day', unit: 'date', kind: 'dimension' },
      { key: 'weekday', label: 'Weekday', unit: 'text', kind: 'dimension' },
      { key: 'week', label: 'Week starting', unit: 'date', kind: 'dimension' },
      { key: 'sessions', label: 'Sessions', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
    ],
    filters: ['dateRange'], required: ['dateRange'], rowCap: 366, maxRangeDays: 366, anchor: '/sessions', ordered: 'day',
  },
]
