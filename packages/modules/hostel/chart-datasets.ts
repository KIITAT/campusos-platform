import type { ChartDataset } from '@campusos/module-framework/chart-datasets'

/** The hostel chart dataset (P2-27 b1.06): a declaration only; the loader lives in chart-data.ts. */
export const chartDatasets: readonly ChartDataset[] = [
  {
    id: 'hostel:bed-capacity', version: 1, label: 'Hostel bed occupancy', roles: ['institution_admin', 'super_admin', 'hostel_staff'],
    scope: 'assigned', shareable: false,
    fields: [
      { key: 'block', label: 'Block', unit: 'text', kind: 'dimension' },
      { key: 'floor', label: 'Floor', unit: 'text', kind: 'dimension' },
      { key: 'beds', label: 'Beds', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
      { key: 'occupied', label: 'Occupied', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
      { key: 'free', label: 'Free', unit: 'count', kind: 'measure', additive: true, nonNegative: true },
      { key: 'occupancyPercent', label: 'Occupancy', unit: 'percent', kind: 'measure' },
    ],
    filters: [], required: [], rowCap: 120, anchor: '/rooms', hierarchy: ['block', 'floor'], pairs: [['occupied', 'beds']],
  },
]
