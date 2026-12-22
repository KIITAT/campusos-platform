import { ADMIN, STAFF, type ModuleManifest } from '@campusos/module-framework'

export const manifest: ModuleManifest = {
  id: 'pos',
  name: 'Restaurant POS',
  description: 'A restaurant till: menu with variants, modifiers and fixed combos, dine-in, takeaway and manual delivery orders, kitchen tickets, several registers with their own bill series, two-person approvals, cash count and close, guest loyalty, and tax invoices posted once to the books.',
  version: '0.7.0',
  alwaysEnabled: false,
  dependsOn: ['finance'],
  pricing: { model: 'not_priced_yet', priceINR: null },
  rolesWithAccess: [...STAFF],
  navEntries: [
    { label: 'Till', href: '/m/pos/till', roles: [...STAFF] },
    { label: 'Orders', href: '/m/pos/orders', roles: [...STAFF] },
    { label: 'Kitchen', href: '/m/pos/kds', roles: [...STAFF] },
    { label: 'Bills', href: '/m/pos/bills', roles: [...STAFF] },
    { label: 'Register', href: '/m/pos/session', roles: [...STAFF] },
    { label: 'POS reports', href: '/m/pos/reports', roles: [...STAFF] },
    { label: 'POS setup', href: '/m/pos/setup', roles: [...ADMIN] },
    { label: 'Menu', href: '/m/pos/menu', roles: [...ADMIN] },
    { label: 'Recipes and stock', href: '/m/pos/stock', roles: [...STAFF] },
    { label: 'Purchases', href: '/m/finance/receipts', roles: [...new Set([...ADMIN, ...STAFF])] },
  ],
  routeRoles: true,
  apiBasePath: '/api/v1/modules/pos',
  desktop: { icon: 'receipt', accent: '#b45309', codes: ['POS'], queues: [{ label: 'Posting exceptions', href: '/m/pos/postings' }] },
  auditEntities: [{ entity: 'pos_bills', roles: ['institution_admin', 'super_admin', 'accounts_staff'] }],
}
