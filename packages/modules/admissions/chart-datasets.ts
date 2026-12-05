import type { ChartDataset } from '@campusos/module-framework/chart-datasets'

/** The admissions chart datasets (P2-27 b1.09, b1.12): declarations only; the loaders live in chart-data.ts. */
const ADMIN = ['institution_admin', 'super_admin'] as const

export const chartDatasets: readonly ChartDataset[] = [
  {
    id: 'admissions:status', version: 1, label: 'Current application states', roles: ADMIN, scope: 'institution', shareable: true,
    fields: [
      { key: 'status', label: 'Status', unit: 'text', kind: 'dimension' },
      { key: 'applications', label: 'Applications', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
    ],
    filters: ['dateRange'], required: ['dateRange'], rowCap: 5, maxRangeDays: 366, anchor: '/applications',
  },
  {
    id: 'admissions:pipeline', version: 1, label: 'Active application pipeline', roles: ADMIN, scope: 'institution', shareable: true,
    fields: [
      { key: 'stage', label: 'Stage', unit: 'text', kind: 'dimension' },
      { key: 'applications', label: 'Applications', unit: 'count', kind: 'measure', nonNegative: true },
    ],
    filters: ['dateRange'], required: ['dateRange'], rowCap: 3, maxRangeDays: 366, anchor: '/applications', ordered: 'stage', stages: 'stage',
  },
  {
    id: 'admissions:stage-flow', version: 1, label: 'Active application stage flow', roles: ADMIN, scope: 'institution', shareable: true,
    fields: [
      { key: 'source', label: 'From', unit: 'text', kind: 'dimension' },
      { key: 'target', label: 'To', unit: 'text', kind: 'dimension' },
      { key: 'applications', label: 'Applications', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
    ],
    filters: ['dateRange'], required: ['dateRange'], rowCap: 2, maxRangeDays: 366, anchor: '/applications', edges: ['source', 'target', 'applications'],
  },
]
