import type { PluginPage, PluginSection } from '@campusos/module-framework'
import * as api from './api'
import { ADMIN, STAFF, choice, field, form, hidden, screen, select, table } from './ui'

const when = (request: Request) => new URL(request.url).searchParams
const today = () => new Date().toISOString().slice(0, 10)
const range = (request: Request) => {
  const p = when(request)
  const to = p.get('to') || today()
  const from = p.get('from') || new Date(Date.parse(to) - 6 * 86_400_000).toISOString().slice(0, 10)
  return { from, to, registerId: p.get('registerId') || undefined }
}
const options = (rows: { id: string; label: string }[]) => rows.map((r) => ({ value: r.id, label: r.label }))
const status = (key = 'status') => ({ key, label: 'Status', kind: 'status' as const })

/** Several outlets: the one a page shows, and the choice between them. With one outlet nothing is added. */
async function at(actor: Parameters<typeof api.listOutlets>[0], request: Request) {
  const list = await api.listOutlets(actor).catch(() => [])
  const many = list.length > 1
  return { many, outletId: when(request).get('outletId') || (many ? list[0]!.id : undefined), outlets: list, outletOptions: options(list.map((o) => ({ id: o.id, label: o.name }))) }
}
const picker = (path: string, data: Record<string, unknown>): PluginSection[] =>
  data.many ? [{ ...form('Show outlet', path, [select('outletId', 'Outlet', 'outletOptions')]), method: 'GET' as const } as PluginSection] : []
const inOutlet = (data: Record<string, unknown>) => (data.outletId ? [hidden('outletId', String(data.outletId))] : [])

export const pages: PluginPage[] = [
  screen({
    path: '/', title: 'Today', menu: 'Today', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const rollup = await api.rollup(actor, { date: when(request).get('date') ?? undefined, outletId: here.outletId })
      return { ...here, rollup, registers: rollup.registers }
    },
    sections: (data) => {
      const r = data.rollup as { date?: string; outlet?: Record<string, number> }
      const out = r.outlet ?? {}
      return [
        ...picker('/', data),
        { kind: 'shortcuts', items: [{ label: 'Open the till', href: '/m/pos/till', description: 'Take orders and payments' }, { label: 'Register', href: '/m/pos/session', description: 'Open, count and close the drawer' }] },
        { kind: 'figures', title: `Trading day ${r.date ?? ''}`, figures: [{ label: 'Bills', value: String(out.bills ?? 0) }, { label: 'Net of credits (paise)', value: String(out.totalPaise ?? 0) }, { label: 'Credits (paise)', value: String(out.creditsTotalPaise ?? 0) }] },
        table('Registers', 'registers', [{ key: 'code', label: 'Register' }, { key: 'bills', label: 'Bills' }, { key: 'totalPaise', label: 'Net of credits', kind: 'money' }, { key: 'variancePaise', label: 'Cash difference', kind: 'money' }, status('state')]),
      ]
    },
  }),
  screen({
    path: '/till', title: 'Till', menu: 'Till', roles: [...STAFF],
    load: async () => ({}),
    sections: () => [{ kind: 'note', text: 'The till is a full-screen page. If it did not open, use the link below.' }, { kind: 'shortcuts', items: [{ label: 'Open the till', href: '/m/pos/till', description: 'Orders, kitchen tickets and payment' }] }],
  }),
  screen({
    path: '/kds', title: 'Kitchen', menu: 'Kitchen', roles: [...STAFF],
    load: async () => ({}),
    sections: () => [{ kind: 'note', text: 'The kitchen screen is a full-screen page. If it did not open, use the link below.' }, { kind: 'shortcuts', items: [{ label: 'Open the kitchen screen', href: '/m/pos/kds', description: 'Tickets by station' }] }],
  }),
  screen({
    path: '/setup', title: 'POS setup', menu: 'POS setup', roles: [...ADMIN],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const o = await api.getOutlet(actor, { outletId: here.outletId }).catch(() => null)
      const layout = o ? await api.getLayout(actor, { outletId: here.outletId }) : { floors: [], tables: [], stations: [] }
      const staff = o ? await api.listStaff(actor, { outletId: here.outletId }) : []
      return { ...here, outlet: o?.outlet ?? null, registers: o?.registers ?? [], floors: layout.floors, tables: layout.tables, stations: layout.stations, staff, floorOptions: options(layout.floors.map((f) => ({ id: f.id as string, label: f.name as string }))) }
    },
    sections: (data) => {
      const o = data.outlet as Record<string, unknown> | null
      const v = (k: string) => (o?.[k] === null || o?.[k] === undefined ? undefined : String(o[k]))
      const f = (name: string, label: string, kind?: Parameters<typeof field>[2], optional = false) => ({ ...field(name, label, kind, optional), ...(v(name) && v(name) !== 'false' ? { value: v(name) } : {}) })
      const extra = inOutlet(data)
      return [
        ...picker('/setup', data),
        table('Outlets', 'outlets', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }]),
        form('Save outlet', '/outlet/save', [
          ...(o ? [hidden('id', String(o.id))] : []), f('name', 'Outlet name'), f('code', 'Code (2 to 8 capitals or digits)'), f('address', 'Address', 'text', true), { ...field('fsaiNo', 'FSSAI number (14 digits)', 'text', true), ...(v('fssaiNo') ? { value: v('fssaiNo') } : {}) }, { ...select('taxProfile', 'Tax profile', choice(['regular_5_no_itc', 'regular_18_specified'])), ...(v('taxProfile') ? { value: v('taxProfile') } : {}) },
          f('seriesPrefix', 'Bill prefix (1 or 2 characters)'), f('taxTemplateId', 'Finance tax template id'), f('warehouseId', 'Finance warehouse id', 'text', true), f('costCenter', 'Cost centre code', 'text', true),
          f('cashAccountId', 'Cash account id', 'text', true), f('upiAccountId', 'UPI account id', 'text', true), f('cardAccountId', 'Card account id', 'text', true),
          f('cogsAccountId', 'Food cost account id (blank: each item own expense account)', 'text', true), f('wastageAccountId', 'Wastage account id', 'text', true),
          f('approvalThresholdPaise', 'Discount approval threshold (paise)', 'number', true), f('maxDiscountBp', 'Largest discount (basis points)', 'number', true), f('billFooter', 'Bill footer', 'text', true), ...(v('pricesIncludeTax') === 'true' ? [f('pricesIncludeTax', 'Prices include GST', 'checkbox', true)] : []), f('kdsWarnMinutes', 'Kitchen: warn after (minutes)', 'number', true), f('kdsLateMinutes', 'Kitchen: late after (minutes)', 'number', true), f('qrOrdering', 'Guests can order from table QR codes', 'checkbox', true),
          f('loyaltyEnabled', 'Loyalty points on', 'checkbox', true), f('earnPointsPer100Rupees', 'Points per 100 rupees', 'number', true), f('redeemValuePaise', 'Paise per point', 'number', true),
          f('minRedeemPoints', 'Smallest redemption (points)', 'number', true), f('maxRedeemBp', 'Largest redemption (basis points of the bill)', 'number', true), f('pointsExpiryDays', 'Points expire after idle days', 'number', true),
        ], ADMIN),
        ...(o ? [form('Add outlet', '/outlet/save', [field('name', 'Outlet name'), field('code', 'Code (2 to 8 capitals or digits)'), field('seriesPrefix', 'Bill prefix (1 or 2 characters)'), field('taxTemplateId', 'Finance tax template id'), field('address', 'Address', 'text', true), field('fsaiNo', 'FSSAI number (14 digits)', 'text', true)], ADMIN)] : []),
        table('Registers', 'registers', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'seriesCode', label: 'Series' }, { key: 'active', label: 'Active', kind: 'bool' }]),
        form('Save register', '/register/save', [hidden('registerId', ''), ...extra, field('code', 'Code'), field('name', 'Name'), field('seriesCode', 'Series character')], ADMIN),
        table('Staff', 'staff', [{ key: 'name', label: 'Name' }, { key: 'email', label: 'E-mail' }, { key: 'capability', label: 'Role at the outlet' }]),
        form('Appoint staff', '/staff/appoint', [...extra, field('userId', 'User id'), select('capability', 'Role at the outlet', choice(['cashier', 'manager', 'kitchen']))], ADMIN),
        form('Remove appointment', '/staff/remove', [...extra, field('userId', 'User id')], ADMIN),
        table('Tables', 'tables', [{ key: 'code', label: 'Table (open for a new QR code)', href: '/m/pos/table-qr?tableId={id}' }, { key: 'seats', label: 'Seats' }, { key: 'active', label: 'Active', kind: 'bool' }]),
        form('Save floor', '/floor/save', [...extra, field('name', 'Floor name')], ADMIN),
        form('Save table', '/table/save', [select('floorId', 'Floor', 'floorOptions'), field('code', 'Table code'), field('seats', 'Seats', 'number', true)], ADMIN),
        table('Stations', 'stations', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'active', label: 'Active', kind: 'bool' }]),
        form('Save station', '/station/save', [...extra, field('code', 'Code'), field('name', 'Name')], ADMIN),
      ]
    },
  }),
  screen({
    path: '/menu', title: 'Menu', menu: 'Menu', roles: [...ADMIN],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const m = await api.getMenu(actor, { outletId: here.outletId })
      const flat = m.items.flatMap((i) => i.variants.map((v) => ({ ...v, item: i.name })))
      return { ...here, items: m.items, variants: flat, combos: m.combos, groups: m.items.flatMap((i) => i.groups), history: await api.menuHistory(actor, { outletId: here.outletId }),
        itemOptions: options(m.items.map((i) => ({ id: i.id, label: i.name }))), stationOptions: options((await api.getLayout(actor, { outletId: here.outletId })).stations.map((s) => ({ id: s.id as string, label: s.name as string }))) }
    },
    sections: (data) => [
      ...picker('/menu', data),
      ...(data.many ? [form('Copy a menu into an outlet that has none', '/menu/copy', [select('fromOutletId', 'From', 'outletOptions'), select('toOutletId', 'To', 'outletOptions')], ADMIN)] : []),
      form('Item availability', '/item/availability', [field('itemId', 'Item id'), field('available', 'Available', 'checkbox', true)], ADMIN),
      table('Items', 'items', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Item' }, { key: 'category', label: 'Category' }, { key: 'pricePaise', label: 'Price', kind: 'money' }, { key: 'rev', label: 'Revision' }]),
      form('Save item', '/item/save', [field('code', 'Code'), field('name', 'Name'), field('category', 'Category'), field('pricePaise', 'Price (paise, before tax)', 'number'), select('stationId', 'Station', 'stationOptions'), field('hsnSac', 'HSN or SAC', 'text', true), field('taxTemplateId', 'Tax template id', 'text', true), field('financeItemId', 'Finance item id', 'text', true), field('description', 'Description guests see', 'text', true), select('diet', 'Diet mark', choice(['veg', 'non_veg', 'egg']), true)], ADMIN),
      table('Variants', 'variants', [{ key: 'item', label: 'Item' }, { key: 'name', label: 'Variant' }, { key: 'pricePaise', label: 'Price', kind: 'money' }]),
      form('Save variant', '/variant/save', [select('itemId', 'Item', 'itemOptions'), field('name', 'Name'), field('pricePaise', 'Price (paise)', 'number')], ADMIN),
      form('Save modifier group', '/group/save', [...inOutlet(data), field('name', 'Name'), field('minSelect', 'Fewest to choose', 'number', true), field('maxSelect', 'Most to choose', 'number', true)], ADMIN),
      form('Save modifier', '/modifier/save', [field('groupId', 'Group id'), field('name', 'Name'), field('deltaPaise', 'Extra price (paise)', 'number', true)], ADMIN),
      form('Link groups to an item', '/item/groups', [select('itemId', 'Item', 'itemOptions'), field('groupIds', 'Group ids, one per line', 'textarea', true)], ADMIN),
      table('Combos', 'combos', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Combo' }, { key: 'pricePaise', label: 'Price', kind: 'money' }]),
      table('Revision history', 'history', [{ key: 'entity', label: 'Kind' }, { key: 'rev', label: 'Revision' }, { key: 'changedAt', label: 'Changed', kind: 'when' }]),
    ] as PluginSection[],
  }),
  screen({
    path: '/orders', title: 'Orders and kitchen', menu: 'Orders', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      return { ...here, orders: await api.listOrders(actor, { outletId: here.outletId }), kots: await api.listKots(actor, { outletId: here.outletId }) }
    },
    sections: (data) => [
      ...picker('/orders', data),
      table('Open orders', 'orders', [{ key: 'orderNo', label: 'Token' }, { key: 'tableCode', label: 'Table' }, { key: 'channel', label: 'Channel' }, { key: 'registerCode', label: 'Opened on' }, { key: 'checkoutRegisterCode', label: 'Paying on' },
        { key: 'lineCount', label: 'Lines' }, { key: 'previewPaise', label: 'Before tax', kind: 'money' }, { ...status(), alertWhen: 'paymentUnknown' }]),
      table('Kitchen tickets', 'kots', [{ key: 'kotNo', label: 'KOT' }, { key: 'stationCode', label: 'Station' }, { key: 'tableCode', label: 'Table' }, { key: 'kind', label: 'Kind' }, status()]),
      form('Set ticket status', '/kot/status', [field('kotId', 'Ticket id'), select('status', 'Status', choice(['ready', 'served']))]),
    ],
  }),
  screen({
    path: '/bills', title: 'Bills', menu: 'Bills', roles: [...STAFF],
    load: async (actor, request) => {
      const p = when(request)
      const here = await at(actor, request)
      const list = await api.listBills(actor, { outletId: here.outletId, q: p.get('q') ?? undefined, from: p.get('from') ?? undefined, to: p.get('to') ?? undefined, registerId: p.get('registerId') ?? undefined })
      const id = p.get('billId')
      const detail = id ? await api.getBill(actor, id) : null
      return { ...here, bills: list.items, detail: detail ? { ...detail, billLines: detail.lines } : null, posted: (detail?.bill.postingStatus as string | undefined) === 'posted', billId: id ?? '', buyer: detail?.bill.buyerGstin ? `Billed to ${String(detail.bill.buyerName)}, GSTIN ${String(detail.bill.buyerGstin)}` : null, tenders: detail?.tenders ?? [], credits: detail?.credits ?? [], lines: detail?.lines ?? [] }
    },
    sections: (data) => {
      const id = data.billId as string
      return [
        ...picker('/bills', data),
        { ...form('Search bills', '/bills', [field('q', 'Bill number starts with', 'text', true), field('from', 'From', 'date', true), field('to', 'To', 'date', true)]), method: 'GET' as const },
        table('Bills', 'bills', [{ key: 'number', label: 'Number', kind: 'code', href: '/m/pos/bills?billId={id}' }, { key: 'businessDate', label: 'Date', kind: 'date' }, { key: 'channel', label: 'Channel' }, { key: 'totalPaise', label: 'Total', kind: 'money' },
          { key: 'registerCode', label: 'Register' }, { key: 'postingStatus', label: 'Books', kind: 'status' }, { key: 'creditedPaise', label: 'Credited', kind: 'money' }]),
        ...(id && data.buyer ? [{ kind: 'note' as const, text: String(data.buyer) }] : []),
        ...(id ? [
          table('Lines', 'lines', [{ key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'taxablePaise', label: 'Amount', kind: 'money' }]),
          table('Payments', 'tenders', [{ key: 'method', label: 'Method' }, { key: 'amountPaise', label: 'Amount', kind: 'money' }, { key: 'matchState', label: 'Matched', kind: 'status' }]),
          table('Credit notes', 'credits', [{ key: 'number', label: 'Number', kind: 'code' }, { key: 'totalPaise', label: 'Total', kind: 'money' }, { key: 'postingStatus', label: 'Books', kind: 'status' }]),
          { kind: 'shortcuts' as const, items: [{ label: 'Print receipt', href: `/m/pos/print?kind=receipt&id=${id}`, description: 'An 80 mm receipt; later prints are marked DUPLICATE' }] },
          form('Request credit approval', '/approval/request', [hidden('kind', 'credit'), hidden('targetId', id), field('reason', 'Reason'), field('lines', 'Lines as billLineId:thousandths, one per line', 'textarea')]),
          ...(data.posted ? [form('Create credit note', '/credit/create', [hidden('billId', id), field('lines', 'Lines as billLineId:thousandths, one per line', 'textarea'), field('reason', 'Reason (10 to 300 characters)', 'textarea'), field('approvalId', 'Approval id'), select('refundMethod', 'Refund by', choice(['cash', 'upi', 'card'])), select('restock', 'Return ingredients to stock?', [{ value: 'true', label: 'yes' }, { value: 'false', label: 'no' }]), field('reference', 'Reference', 'text', true)])] : []),
          form('Record a digital refund', '/refund/settle', [field('refundId', 'Refund id'), field('reference', 'Reference')]),
        ] : []),
      ] as PluginSection[]
    },
  }),
  screen({
    path: '/session', title: 'Register', menu: 'Register', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const s = await api.getSession(actor, { outletId: here.outletId })
      const roll = await api.rollup(actor, { outletId: here.outletId }).catch(() => ({ registers: [] as unknown[] }))
      const reg = await api.getOutlet(actor, { outletId: here.outletId })
      return { ...here, session: s.session, current: s.session ? [s.session] : [], rollupRows: roll.registers, registerOptions: options(reg.registers.map((r) => ({ id: r.id, label: r.name }))), sessionId: (s.session as { id?: string } | null)?.id ?? '' }
    },
    sections: (data) => [
      ...picker('/session', data),
      table('Your register', 'current', [{ key: 'registerCode', label: 'Register' }, { key: 'businessDate', label: 'Trading day', kind: 'date' }, { key: 'openingFloatPaise', label: 'Opening float', kind: 'money' }, status()]),
      form('Open register', '/session/open', [select('registerId', 'Register', 'registerOptions'), field('openingFloatPaise', 'Opening float (paise)', 'number', true)]),
      form('Cash in', '/session/cash', [hidden('sessionId', String(data.sessionId)), hidden('kind', 'pay_in'), field('amountPaise', 'Amount (paise)', 'number'), field('reason', 'Reason')]),
      form('Cash out', '/session/cash', [hidden('sessionId', String(data.sessionId)), hidden('kind', 'pay_out'), field('amountPaise', 'Amount (paise)', 'number'), field('reason', 'Reason')]),
      form('Cash deposit', '/session/cash', [hidden('sessionId', String(data.sessionId)), hidden('kind', 'deposit'), field('amountPaise', 'Amount (paise)', 'number'), field('reason', 'Reason')]),
      form('Count cash', '/session/count', [hidden('sessionId', String(data.sessionId)), field('countedCashPaise', 'Cash counted (paise)', 'number')]),
      form('Close register', '/session/close', [hidden('sessionId', String(data.sessionId)), field('varianceReason', 'Reason for a difference', 'text', true)]),
      form('Match a digital payment', '/tender/match', [field('tenderId', 'Payment id'), select('state', 'Result', choice(['matched', 'exception'])), field('note', 'Note')]),
      table('All registers today', 'rollupRows', [{ key: 'code', label: 'Register' }, { key: 'bills', label: 'Bills' }, { key: 'totalPaise', label: 'Net of credits', kind: 'money' }, status('state')]),
    ],
  }),
  screen({
    path: '/approvals', title: 'Approvals', menu: undefined, roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      return { ...here, approvals: await api.listApprovals(actor, { status: 'pending', outletId: here.outletId }) }
    },
    sections: (data) => [
      ...picker('/approvals', data),
      table('Waiting for a manager', 'approvals', [{ key: 'kind', label: 'Kind' }, { key: 'amountPaise', label: 'Amount', kind: 'money' }, { key: 'reason', label: 'Reason' }, { key: 'requestedAt', label: 'Asked', kind: 'when' }, { key: 'id', label: 'Id', kind: 'code' }]),
      form('Approve', '/approval/decide', [field('approvalId', 'Approval id'), hidden('decision', 'approve'), field('note', 'Note', 'text', true)]),
      form('Reject', '/approval/decide', [field('approvalId', 'Approval id'), hidden('decision', 'reject'), field('note', 'Note', 'text', true)]),
    ],
  }),
  screen({
    path: '/postings', title: 'Posting queue', menu: undefined, roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      return { ...here, postings: await api.listPostings(actor, { outletId: here.outletId }) }
    },
    sections: (data) => [
      ...picker('/postings', data),
      table('Not yet in the books', 'postings', [{ key: 'number', label: 'Document', kind: 'code' }, { key: 'sourceKind', label: 'Kind' }, status(), { key: 'exceptionCode', label: 'Reason' }, { key: 'attempts', label: 'Tries' }, { key: 'nextTryAt', label: 'Next try', kind: 'when' }, { key: 'id', label: 'Id', kind: 'code' }]),
      form('Retry', '/posting/retry', [field('postingId', 'Posting id')]),
      form('Retry on a date', '/posting/retry-on-date', [field('postingId', 'Posting id'), field('date', 'Post on', 'date'), field('reason', 'Reason (10 to 300 characters)', 'textarea')], ADMIN),
    ],
  }),
  screen({
    path: '/stock', title: 'Recipes and stock', menu: 'Recipes and stock', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const p = when(request)
      const targetKind = p.get('targetKind') ?? ''
      const targetId = p.get('targetId') ?? ''
      const choices = await api.stockChoices(actor, here.outletId).catch(() => ({ items: [], targets: [] }))
      const recipe = targetId ? await api.getRecipe(actor, { targetKind, targetId }).catch(() => []) : []
      const low = await api.lowStock(actor, { outletId: here.outletId }).catch(() => [])
      return { ...here, targetKind, targetId, targets: choices.targets, stockOptions: options(choices.items), stockIds: choices.items, recipe, low }
    },
    sections: (data) => [
      ...picker('/stock', data),
      table('Low stock', 'low', [{ key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Held (thousandths)' }, { key: 'reorderLevelMilli', label: 'Reorder at (thousandths)' }]),
      table('Recipes', 'targets', [{ key: 'name', label: 'Sold as (open to edit)', href: '/m/pos/stock?targetKind={kind}&targetId={id}' }, { key: 'kind', label: 'Kind' }, { key: 'lines', label: 'Ingredients' }]),
      ...(data.targetId ? [
        table('This recipe', 'recipe', [{ key: 'name', label: 'Ingredient' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'uom', label: 'Unit' }]),
        form('Save recipe', '/recipe/save', [hidden('targetKind', String(data.targetKind)), hidden('targetId', String(data.targetId)), field('lines', 'One per line as stockItemId:quantity:unit, blank clears', 'textarea', true)]),
      ] : []),
      table('Stock items', 'stockIds', [{ key: 'label', label: 'Item' }, { key: 'id', label: 'Id', kind: 'code' }]),
      form('Record wastage', '/wastage/record', [...inOutlet(data), select('financeItemId', 'Item', 'stockOptions'), field('qty', 'Quantity'), field('uom', 'Unit (blank: the item own unit)', 'text', true), field('reason', 'Reason')]),
      form('Stock count', '/stock/count', [...inOutlet(data), field('lines', 'One per line as stockItemId:counted:unit', 'textarea')]),
    ],
  }),
  screen({
    path: '/reports', title: 'POS reports', menu: 'POS reports', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const r = { ...range(request), outletId: here.outletId }
      return { ...here, ...r, sales: await api.salesReport(actor, r), items: await api.itemsReport(actor, r), tenders: (await api.tendersReport(actor, r)).methods, tax: await api.taxReport(actor, r), series: await api.seriesReport(actor, { registerId: r.registerId, outletId: r.outletId }), stock: await api.stockReport(actor, { outletId: r.outletId }), foodCost: (await api.foodCostReport(actor, r)).items, wastage: await api.wastageReport(actor, r), loyalty: [await api.loyaltyReport(actor, { from: r.from, to: r.to, outletId: r.outletId })] }
    },
    sections: (data) => [
      ...picker('/reports', data),
      { ...form('Date range', '/reports', [field('from', 'From', 'date', true), field('to', 'To', 'date', true), field('registerId', 'Register id', 'text', true)]), method: 'GET' as const },
      table('Sales', 'sales', [{ key: 'date', label: 'Date', kind: 'date' }, { key: 'channel', label: 'Channel' }, { key: 'register', label: 'Register' }, { key: 'bills', label: 'Bills' }, { key: 'totalPaise', label: 'Total', kind: 'money' }, { key: 'creditPaise', label: 'Credits', kind: 'money' }, { key: 'netOfCreditsPaise', label: 'Net of credits', kind: 'money' }]),
      table('Items', 'items', [{ key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'netPaise', label: 'Value', kind: 'money' }]),
      table('Tenders', 'tenders', [{ key: 'date', label: 'Date', kind: 'date' }, { key: 'register', label: 'Register' }, { key: 'method', label: 'Method' }, { key: 'amountPaise', label: 'Amount', kind: 'money' }, { key: 'unmatched', label: 'Unmatched' }]),
      table('Tax', 'tax', [{ key: 'component', label: 'Component' }, { key: 'rateBp', label: 'Rate (basis points)' }, { key: 'taxablePaise', label: 'Taxable', kind: 'money' }, { key: 'taxPaise', label: 'Tax', kind: 'money' }]),
      table('Number series', 'series', [{ key: 'register', label: 'Register' }, { key: 'series', label: 'Series' }, { key: 'scope', label: 'Year' }, { key: 'last', label: 'Last number' }]),
      table('Food cost', 'foodCost', [{ key: 'name', label: 'Item' }, { key: 'netSalesPaise', label: 'Net sales', kind: 'money' }, { key: 'consumptionPaise', label: 'Ingredients used', kind: 'money' }, { key: 'foodCostPct', label: 'Food cost %' }]),
      table('Stock in the store', 'stock', [{ key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'valuePaise', label: 'Value', kind: 'money' }, { key: 'low', label: 'Low', kind: 'bool' }]),
      table('Wastage', 'wastage', [{ key: 'date', label: 'Date', kind: 'date' }, { key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'valuePaise', label: 'Value', kind: 'money' }, { key: 'reason', label: 'Reason' }]),
      table('Loyalty points', 'loyalty', [{ key: 'earned', label: 'Earned' }, { key: 'redeemed', label: 'Redeemed' }, { key: 'expired', label: 'Expired' }, { key: 'outstandingPoints', label: 'Outstanding' }]),
    ],
  }),
]
