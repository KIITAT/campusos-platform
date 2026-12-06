import type { ChartDataset } from '@campusos/module-framework/chart-datasets'

/** The fees chart datasets (P2-27 b1.04, b1.11): declarations only; the loaders live in chart-data.ts. */
const OFFICE = ['institution_admin', 'super_admin', 'accounts_staff'] as const

export const chartDatasets: readonly ChartDataset[] = [
  {
    id: 'fees:posted-fees', version: 1, label: 'Posted fee totals', roles: OFFICE, scope: 'institution', shareable: true,
    fields: [
      { key: 'term', label: 'Term', unit: 'text', kind: 'dimension' },
      { key: 'billedPaise', label: 'Billed', unit: 'paise', kind: 'measure', additive: true },
      { key: 'collectedPaise', label: 'Collected', unit: 'paise', kind: 'measure', additive: true, nonNegative: true },
      { key: 'refundedPaise', label: 'Refunded', unit: 'paise', kind: 'measure', additive: true, nonNegative: true },
      { key: 'netPaise', label: 'Net collected', unit: 'paise', kind: 'measure', additive: true },
      { key: 'balancePaise', label: 'Balance', unit: 'paise', kind: 'measure', additive: true },
    ],
    filters: ['termCode'], required: ['termCode'], rowCap: 1, anchor: '/dues',
  },
  {
    id: 'fees:receipt-flow', version: 1, label: 'Live receipt flows', roles: OFFICE, scope: 'institution', shareable: true,
    fields: [
      { key: 'source', label: 'From', unit: 'text', kind: 'dimension' },
      { key: 'target', label: 'To', unit: 'text', kind: 'dimension' },
      { key: 'amountPaise', label: 'Amount', unit: 'paise', kind: 'measure', additive: true, nonNegative: true },
    ],
    filters: ['termCode'], required: ['termCode'], rowCap: 2, anchor: '/dues', edges: ['source', 'target', 'amountPaise'],
  },
  {
    id: 'fees:collection-target', version: 1, label: 'Posted fee collection against billed', roles: OFFICE, scope: 'institution', shareable: true,
    fields: [
      { key: 'term', label: 'Term', unit: 'text', kind: 'dimension' },
      { key: 'collectedTowardTarget', label: 'Collected toward target', unit: 'paise', kind: 'measure', nonNegative: true },
      { key: 'billedTarget', label: 'Billed target', unit: 'paise', kind: 'measure', nonNegative: true },
      { key: 'netCollected', label: 'Net collected', unit: 'paise', kind: 'measure' },
    ],
    filters: ['termCode'], required: ['termCode'], rowCap: 1, anchor: '/dues', pairs: [['collectedTowardTarget', 'billedTarget']],
  },
]
