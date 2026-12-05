import type { ChartDataset } from '@campusos/module-framework/chart-datasets'

/** The examinations chart dataset (P2-27 b1.10): a declaration only; the loader lives in chart-data.ts. */
export const chartDatasets: readonly ChartDataset[] = [
  {
    id: 'examinations:schedule', version: 1, label: 'Exam schedule', roles: ['institution_admin', 'super_admin'], scope: 'institution', shareable: true,
    fields: [
      { key: 'day', label: 'Day', unit: 'date', kind: 'dimension' },
      { key: 'examKind', label: 'Kind', unit: 'text', kind: 'dimension' },
      { key: 'exams', label: 'Exams', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
    ],
    filters: ['dateRange'], required: ['dateRange'], rowCap: 366, maxRangeDays: 366, anchor: '/exams',
  },
]
