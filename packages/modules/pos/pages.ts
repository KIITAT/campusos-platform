import type { PluginField, PluginPage, PluginSection } from '@campusos/module-framework'
import { listAccounts, listCostCenters, listItems, listTaxes, listWarehouses } from '@campusos/module-finance/api'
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
const rs = (paise: unknown) => '₹' + (Number(paise) / 100).toFixed(2)
/** Choices from finance records: the usable ones, and the saved one even if no longer usable, so saving again does not drop it. */
const usable = <T>(rows: T[], ok: (r: T) => unknown, saved: unknown, value: (r: T) => string, label: (r: T) => string) =>
  rows.filter((r) => ok(r) || value(r) === saved).map((r) => ({ value: value(r), label: ok(r) ? label(r) : `${label(r)} (not in use)` }))
const coded = (r: { code: string; name: string }) => `${r.code} ${r.name}`
const taxOptions = async (actor: Parameters<typeof listTaxes>[0], saved?: unknown) =>
  usable((await listTaxes(actor)).templates, (t) => !t.archived && t.kind === 'gst', saved, (t) => t.id, (t) => t.name)
/** Amounts are typed in paise until the routes take rupees (NEW-1631). */
const paise = (name: string, label: string, optional = false, value?: string): PluginField => ({ ...field(name, label, 'number', optional, 'In paise, not rupees: for ₹120 type 12000.'), value })
const stockColumns = (items: string, qty: string): PluginField[] => [select('financeItemId', 'Item', items), { ...field('qty', qty, 'number'), step: 'any' }, field('uom', 'Unit (blank: the item’s own)', 'text', true)]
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
/** A link to another view of the same page stays in the outlet it shows. */
const keep = (data: Record<string, unknown>) => (data.outletId ? `&outletId=${encodeURIComponent(String(data.outletId))}` : '')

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
      const at_ = { outletId: here.outletId }
      const o = await api.getOutlet(actor, at_).catch(() => null)
      const layout = o ? await api.getLayout(actor, at_) : { floors: [], tables: [], stations: [] }
      const staff = o ? await api.listStaff(actor, at_) : []
      const saved = o?.outlet
      const accounts = await listAccounts(actor)
      const account = (kind: 'cash' | 'bank', id: unknown) => usable(accounts, (a) => !a.isGroup && !a.archivedAt && (a.subtype === kind || a.purpose === kind), id, (a) => a.id, coded)
      const expense = (id: unknown) => usable(accounts, (a) => !a.isGroup && !a.archivedAt && a.type === 'expense', id, (a) => a.id, coded)
      return { ...here, taxOptions: await taxOptions(actor, saved?.taxTemplateId), cashOptions: account('cash', saved?.cashAccountId), upiOptions: account('bank', saved?.upiAccountId), cardOptions: account('bank', saved?.cardAccountId),
        cogsOptions: expense(saved?.cogsAccountId), wastageOptions: expense(saved?.wastageAccountId),
        warehouseOptions: usable(await listWarehouses(actor), (w) => !w.archivedAt && !w.isGroup, saved?.warehouseId, (w) => w.id, coded),
        costCenterOptions: usable(await listCostCenters(actor), (c) => !c.archivedAt, saved?.costCenter, (c) => c.code, coded),
        staffOptions: (await api.staffChoices(actor)).map((u) => ({ value: u.id, label: `${u.name ?? u.email} · ${u.role}` })),
        appointedOptions: staff.map((s) => ({ value: String(s.userId), label: `${s.name ?? s.email} · ${s.capability}` })),
        outlet: o?.outlet ?? null, registers: o?.registers ?? [], floors: layout.floors, tables: layout.tables, stations: layout.stations, staff, floorOptions: options(layout.floors.map((f) => ({ id: f.id as string, label: f.name as string }))) }
    },
    sections: (data) => {
      const o = data.outlet as Record<string, unknown> | null
      const v = (k: string) => (o?.[k] === null || o?.[k] === undefined ? undefined : String(o[k]))
      const f = (name: string, label: string, kind?: Parameters<typeof field>[2], optional = false) => ({ ...field(name, label, kind, optional), ...(v(name) && v(name) !== 'false' ? { value: v(name) } : {}) })
      const extra = inOutlet(data)
      const s = (name: string, label: string, list: string, optional = false) => ({ ...select(name, label, list, optional), ...(v(name) ? { value: v(name) } : {}) })
      return [
        ...picker('/setup', data),
        table('Outlets', 'outlets', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }]),
        form('Save outlet', '/outlet/save', [
          ...(o ? [hidden('id', String(o.id))] : []), f('name', 'Outlet name'), f('code', 'Code (2 to 8 capitals or digits)'), f('address', 'Address', 'text', true), { ...field('fsaiNo', 'FSSAI number (14 digits)', 'text', true), ...(v('fssaiNo') ? { value: v('fssaiNo') } : {}) }, { ...select('taxProfile', 'Tax profile', choice(['regular_5_no_itc', 'regular_18_specified'])), ...(v('taxProfile') ? { value: v('taxProfile') } : {}) },
          f('seriesPrefix', 'Bill prefix (1 or 2 characters)'), s('taxTemplateId', 'Tax template', 'taxOptions'), s('warehouseId', 'Warehouse', 'warehouseOptions', true), s('costCenter', 'Cost centre', 'costCenterOptions', true),
          s('cashAccountId', 'Cash account', 'cashOptions', true), s('upiAccountId', 'UPI account', 'upiOptions', true), s('cardAccountId', 'Card account', 'cardOptions', true),
          s('cogsAccountId', 'Food cost account (blank: each item’s own expense account)', 'cogsOptions', true), s('wastageAccountId', 'Wastage account', 'wastageOptions', true),
          f('approvalThresholdPaise', 'Discount approval threshold (paise)', 'number', true), f('maxDiscountBp', 'Largest discount (basis points)', 'number', true), f('billFooter', 'Bill footer', 'text', true), ...(v('pricesIncludeTax') === 'true' ? [f('pricesIncludeTax', 'Prices include GST', 'checkbox', true)] : []), f('kdsWarnMinutes', 'Kitchen: warn after (minutes)', 'number', true), f('kdsLateMinutes', 'Kitchen: late after (minutes)', 'number', true), f('qrOrdering', 'Guests can order from table QR codes', 'checkbox', true),
          { ...f('offlineEnabled', 'Allow offline billing on desktops', 'checkbox', true), hint: 'Ask your accountant first: a lost computer leaves a gap of 500 invoice numbers or more.' },
          f('loyaltyEnabled', 'Loyalty points on', 'checkbox', true), f('earnPointsPer100Rupees', 'Points per 100 rupees', 'number', true), f('redeemValuePaise', 'Paise per point', 'number', true),
          f('minRedeemPoints', 'Smallest redemption (points)', 'number', true), f('maxRedeemBp', 'Largest redemption (basis points of the bill)', 'number', true), f('pointsExpiryDays', 'Points expire after idle days', 'number', true),
        ], ADMIN),
        ...(o ? [form('Add outlet', '/outlet/save', [field('name', 'Outlet name'), field('code', 'Code (2 to 8 capitals or digits)'), field('seriesPrefix', 'Bill prefix (1 or 2 characters)'), select('taxTemplateId', 'Tax template', 'taxOptions'), field('address', 'Address', 'text', true), field('fsaiNo', 'FSSAI number (14 digits)', 'text', true)], ADMIN)] : []),
        table('Registers', 'registers', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'seriesCode', label: 'Series' }, { key: 'active', label: 'Active', kind: 'bool' }]),
        form('Save register', '/register/save', [hidden('registerId', ''), ...extra, field('code', 'Code'), field('name', 'Name'), field('seriesCode', 'Series character')], ADMIN),
        table('Staff', 'staff', [{ key: 'name', label: 'Name' }, { key: 'email', label: 'E-mail' }, { key: 'capability', label: 'Role at the outlet' }]),
        form('Appoint staff', '/staff/appoint', [...extra, select('userId', 'Person', 'staffOptions'), select('capability', 'Role at the outlet', choice(['cashier', 'manager', 'kitchen']))], ADMIN),
        form('Remove appointment', '/staff/remove', [...extra, select('userId', 'Person', 'appointedOptions')], ADMIN),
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
      const at_ = { outletId: here.outletId }
      const p = when(request)
      const itemId = p.get('itemId') ?? ''
      const m = await api.getMenu(actor, at_)
      const flat = m.items.flatMap((i) => i.variants.map((v) => ({ ...v, item: i.name })))
      const open = m.items.find((i) => i.id === itemId)
      // A save replaces the whole row, so the fields this form does not show are sent back from the last revision.
      const last = async (entity: 'item' | 'variant', id?: string) => (id ? ((await api.menuHistory(actor, { ...at_, entity, id }))[0]?.snapshot as Record<string, unknown> | undefined) : undefined) ?? null
      const modifiers = [...new Map(m.items.flatMap((i) => i.groups.flatMap((g) => g.modifiers.map((x) => [x.id, { ...x, group: g.name }] as const)))).values()]
      const linked = open?.groups.map((g) => g.id).join(',') ?? ''
      const groups = options((await api.listGroups(actor, at_)).map((g) => ({ id: g.id, label: g.name })))
      return { ...here, openItem: await last('item', open?.id), openVariant: await last('variant', flat.find((v) => v.id === p.get('variantId'))?.id), openModifier: modifiers.find((x) => x.id === p.get('modifierId')) ?? null, modifiers,
        itemId: open?.id ?? '', linked, groupOptions: groups, linkOptions: [...groups, { value: 'none', label: 'None of them' }], taxOptions: await taxOptions(actor),
        financeItemOptions: options((await listItems(actor)).map((i) => ({ id: i.id, label: coded(i) }))), items: m.items, variants: flat, combos: m.combos, groups: m.items.flatMap((i) => i.groups), history: await api.menuHistory(actor, at_),
        itemOptions: options(m.items.map((i) => ({ id: i.id, label: i.name }))), stationOptions: options((await api.getLayout(actor, at_)).stations.map((s) => ({ id: s.id as string, label: s.name as string }))) }
    },
    sections: (data) => {
      const item = data.openItem as Record<string, unknown> | null
      const variant = data.openVariant as Record<string, unknown> | null
      const modifier = data.openModifier as Record<string, unknown> | null
      const v = (x: unknown) => String(x ?? '')
      return [
      ...picker('/menu', data),
      ...(data.many ? [form('Copy a menu into an outlet that has none', '/menu/copy', [select('fromOutletId', 'From', 'outletOptions'), select('toOutletId', 'To', 'outletOptions')], ADMIN)] : []),
      form('Item availability', '/item/availability', [select('itemId', 'Item', 'itemOptions'), field('available', 'Available', 'checkbox', true)], ADMIN),
      table('Items', 'items', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Item', href: `/m/pos/menu?itemId={id}${keep(data)}` }, { key: 'category', label: 'Category' }, { key: 'pricePaise', label: 'Price', kind: 'money' }, { key: 'rev', label: 'Revision' }]),
      form('Save item', '/item/save', [...inOutlet(data), field('code', 'Code'), field('name', 'Name'), field('category', 'Category'), paise('pricePaise', 'Price (paise, before tax)'), select('stationId', 'Station', 'stationOptions'), field('hsnSac', 'HSN or SAC', 'text', true), select('taxTemplateId', 'Tax template (blank: the outlet’s)', 'taxOptions', true), select('financeItemId', 'Finance item', 'financeItemOptions', true), field('description', 'Description guests see', 'text', true), select('diet', 'Diet mark', choice(['veg', 'non_veg', 'egg']), true)], ADMIN),
      ...(item ? [form('Correct item', '/item/save', [hidden('id', v(item.id)), hidden('code', v(item.code)), hidden('category', v(item.category)), hidden('stationId', v(item.station_id)), hidden('hsnSac', v(item.hsn_sac)), hidden('taxTemplateId', v(item.tax_template_id)), hidden('financeItemId', v(item.finance_item_id)), hidden('position', v(item.position)), { ...field('name', 'Name'), value: v(item.name) }, paise('pricePaise', 'Price (paise, before tax)', false, v(item.price_paise)), { ...field('description', 'Description guests see', 'text', true), value: v(item.description) }, { ...select('diet', 'Diet mark', choice(['veg', 'non_veg', 'egg']), true), value: v(item.diet) }], ADMIN)] : []),
      table('Variants', 'variants', [{ key: 'item', label: 'Item' }, { key: 'name', label: 'Variant', href: `/m/pos/menu?variantId={id}${keep(data)}` }, { key: 'pricePaise', label: 'Price', kind: 'money' }]),
      form('Save variant', '/variant/save', [select('itemId', 'Item', 'itemOptions'), field('name', 'Name'), paise('pricePaise', 'Price (paise)')], ADMIN),
      ...(variant ? [form('Correct variant', '/variant/save', [hidden('id', v(variant.id)), hidden('itemId', v(variant.item_id)), hidden('financeItemId', v(variant.finance_item_id)), { ...field('name', 'Name'), value: v(variant.name) }, paise('pricePaise', 'Price (paise)', false, v(variant.price_paise))], ADMIN)] : []),
      form('Save modifier group', '/group/save', [...inOutlet(data), field('name', 'Name'), field('minSelect', 'Fewest to choose', 'number', true), field('maxSelect', 'Most to choose', 'number', true)], ADMIN),
      form('Save modifier', '/modifier/save', [select('groupId', 'Group', 'groupOptions'), field('name', 'Name'), paise('deltaPaise', 'Extra price (paise)', true)], ADMIN),
      table('Modifiers', 'modifiers', [{ key: 'group', label: 'Group' }, { key: 'name', label: 'Modifier', href: `/m/pos/menu?modifierId={id}${keep(data)}` }, { key: 'deltaPaise', label: 'Extra price', kind: 'money' }]),
      ...(modifier ? [form('Correct modifier', '/modifier/save', [hidden('id', v(modifier.id)), hidden('groupId', v(modifier.groupId)), { ...field('name', 'Name'), value: v(modifier.name) }, paise('deltaPaise', 'Extra price (paise)', false, v(modifier.deltaPaise))], ADMIN)] : []),
      // Only for an opened item: saving replaces its groups, so the boxes must start as that item's.
      !data.itemId ? { kind: 'note', text: 'Open an item in the list to choose its modifier groups.' } : form('Link groups to an item', '/item/groups', [hidden('itemId', String(data.itemId)), { name: 'groupIds', label: 'Modifier groups', kind: 'checkboxes', options: 'linkOptions', optional: true, value: String(data.linked), hint: 'What is ticked replaces the item’s groups; to clear them, tick only “None of them”.' }], ADMIN),
      table('Combos', 'combos', [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Combo' }, { key: 'pricePaise', label: 'Price', kind: 'money' }]),
      table('Revision history', 'history', [{ key: 'entity', label: 'Kind' }, { key: 'rev', label: 'Revision' }, { key: 'changedAt', label: 'Changed', kind: 'when' }]),
      ] as PluginSection[]
    },
  }),
  screen({
    path: '/orders', title: 'Orders and kitchen', menu: 'Orders', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const kots = await api.listKots(actor, { outletId: here.outletId })
      return { ...here, orders: await api.listOrders(actor, { outletId: here.outletId }), kots, kotOptions: kots.filter((k) => k.status !== 'served').map((k) => ({ value: String(k.id), label: `KOT ${k.kotNo} · ${k.stationCode} · ${k.tableCode ?? k.channel} · ${k.status}` })) }
    },
    sections: (data) => [
      ...picker('/orders', data),
      table('Open orders', 'orders', [{ key: 'orderNo', label: 'Token' }, { key: 'tableCode', label: 'Table' }, { key: 'channel', label: 'Channel' }, { key: 'registerCode', label: 'Opened on' }, { key: 'checkoutRegisterCode', label: 'Paying on' },
        { key: 'lineCount', label: 'Lines' }, { key: 'previewPaise', label: 'Before tax', kind: 'money' }, { ...status(), alertWhen: 'paymentUnknown' }]),
      table('Kitchen tickets', 'kots', [{ key: 'kotNo', label: 'KOT' }, { key: 'stationCode', label: 'Station' }, { key: 'tableCode', label: 'Table' }, { key: 'kind', label: 'Kind' }, status()]),
      form('Set ticket status', '/kot/status', [select('kotId', 'Ticket', 'kotOptions'), select('status', 'Status', choice(['ready', 'served']))]),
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
      // The accounts office reads bills but has no part in till approvals: an empty list, not a refused page.
      const approved = id ? await api.listApprovals(actor, { status: 'approved', outletId: here.outletId }).catch(() => []) : []
      const dayAgo = Date.now() - 86_400_000
      const refunds = id ? await api.listCredits(actor, { billId: id, outletId: here.outletId }) : []
      return { ...here, buyer: detail?.bill.buyerGstin ? `Billed to ${String(detail.bill.buyerName)}, GSTIN ${String(detail.bill.buyerGstin)}` : null, billLineOptions: (detail?.lines ?? []).map((l) => ({ value: String(l.id), label: `${l.seq}. ${l.name}${l.detail ? ` (${l.detail})` : ''} × ${Number(l.qtyMilli) / 1000}` })),
        approvalOptions: approved.filter((a) => a.kind === 'credit' && a.targetId === id && new Date(a.requestedAt).getTime() > dayAgo).map((a) => ({ value: a.id, label: `${a.reason} · ${rs(a.amountPaise)}` })),
        refundOptions: refunds.filter((c) => c.refundStatus === 'pending_external').map((c) => ({ value: String(c.refundId), label: `${c.number} · ${c.refundMethod} · ${rs(c.totalPaise)}` })),
        bills: list.items, detail: detail ? { ...detail, billLines: detail.lines } : null, posted: (detail?.bill.postingStatus as string | undefined) === 'posted', billId: id ?? '', tenders: detail?.tenders ?? [], credits: detail?.credits ?? [], lines: detail?.lines ?? [] }
    },
    sections: (data) => {
      const id = data.billId as string
      const credited: PluginField = { name: 'lines', label: 'Lines to credit', kind: 'lines', lineCount: Math.max((data.lines as unknown[]).length, 1), columns: [select('billLineId', 'Line', 'billLineOptions'), field('qtyMilli', 'Quantity (thousandths)', 'number')] }
      return [
        ...picker('/bills', data),
        { ...form('Search bills', '/bills', [...inOutlet(data), field('q', 'Bill number starts with', 'text', true), field('from', 'From', 'date', true), field('to', 'To', 'date', true)]), method: 'GET' as const },
        table('Bills', 'bills', [{ key: 'number', label: 'Number', kind: 'code', href: `/m/pos/bills?billId={id}${keep(data)}` }, { key: 'businessDate', label: 'Date', kind: 'date' }, { key: 'channel', label: 'Channel' }, { key: 'totalPaise', label: 'Total', kind: 'money' },
          { key: 'registerCode', label: 'Register' }, { key: 'postingStatus', label: 'Books', kind: 'status' }, { key: 'creditedPaise', label: 'Credited', kind: 'money' }]),
        ...(id && data.buyer ? [{ kind: 'note' as const, text: String(data.buyer) }] : []),
        ...(id ? [
          table('Lines', 'lines', [{ key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'taxablePaise', label: 'Amount', kind: 'money' }]),
          table('Payments', 'tenders', [{ key: 'method', label: 'Method' }, { key: 'amountPaise', label: 'Amount', kind: 'money' }, { key: 'matchState', label: 'Matched', kind: 'status' }]),
          table('Credit notes', 'credits', [{ key: 'number', label: 'Number', kind: 'code' }, { key: 'totalPaise', label: 'Total', kind: 'money' }, { key: 'postingStatus', label: 'Books', kind: 'status' }]),
          { kind: 'shortcuts' as const, items: [{ label: 'Print receipt', href: `/m/pos/print?kind=receipt&id=${id}`, description: 'An 80 mm receipt; later prints are marked DUPLICATE' }] },
          form('Request credit approval', '/approval/request', [hidden('kind', 'credit'), hidden('targetId', id), field('reason', 'Reason'), credited]),
          ...(data.posted ? [form('Create credit note', '/credit/create', [hidden('billId', id), credited, field('reason', 'Reason (10 to 300 characters)', 'textarea'), select('approvalId', 'Approval', 'approvalOptions'), select('refundMethod', 'Refund by', choice(['cash', 'upi', 'card'])), select('restock', 'Return ingredients to stock?', [{ value: 'true', label: 'yes' }, { value: 'false', label: 'no' }]), field('reference', 'Reference', 'text', true)])] : []),
          form('Record a digital refund', '/refund/settle', [select('refundId', 'Refund', 'refundOptions'), field('reference', 'Reference')]),
        ] : []),
      ] as PluginSection[]
    },
  }),
  screen({
    path: '/session', title: 'Register', menu: 'Register', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const at_ = { outletId: here.outletId }
      const s = await api.getSession(actor, at_)
      const roll = await api.rollup(actor, at_).catch(() => ({ registers: [] as unknown[] }))
      const reg = await api.getOutlet(actor, at_)
      const tenders = await api.unmatchedTenders(actor, at_).catch(() => [])
      return { ...here, tenderOptions: tenders.map((t) => ({ value: t.id, label: `${t.number} · ${t.method} · ${rs(t.amountPaise)} · ${t.matchState}` })), session: s.session, current: s.session ? [s.session] : [], rollupRows: roll.registers, registerOptions: options(reg.registers.map((r) => ({ id: r.id, label: r.name }))), sessionId: (s.session as { id?: string } | null)?.id ?? '' }
    },
    sections: (data) => [
      ...picker('/session', data),
      table('Your register', 'current', [{ key: 'registerCode', label: 'Register' }, { key: 'businessDate', label: 'Trading day', kind: 'date' }, { key: 'openingFloatPaise', label: 'Opening float', kind: 'money' }, status()]),
      form('Open register', '/session/open', [select('registerId', 'Register', 'registerOptions'), paise('openingFloatPaise', 'Opening float (paise)', true)]),
      form('Cash in', '/session/cash', [hidden('sessionId', String(data.sessionId)), hidden('kind', 'pay_in'), paise('amountPaise', 'Amount (paise)'), field('reason', 'Reason')]),
      form('Cash out', '/session/cash', [hidden('sessionId', String(data.sessionId)), hidden('kind', 'pay_out'), paise('amountPaise', 'Amount (paise)'), field('reason', 'Reason')]),
      form('Cash deposit', '/session/cash', [hidden('sessionId', String(data.sessionId)), hidden('kind', 'deposit'), paise('amountPaise', 'Amount (paise)'), field('reason', 'Reason')]),
      form('Count cash', '/session/count', [hidden('sessionId', String(data.sessionId)), paise('countedCashPaise', 'Cash counted (paise)')]),
      form('Close register', '/session/close', [hidden('sessionId', String(data.sessionId)), field('varianceReason', 'Reason for a difference', 'text', true)]),
      form('Match a digital payment', '/tender/match', [select('tenderId', 'Payment', 'tenderOptions'), select('state', 'Result', choice(['matched', 'exception'])), field('note', 'Note')]),
      table('All registers today', 'rollupRows', [{ key: 'code', label: 'Register' }, { key: 'bills', label: 'Bills' }, { key: 'totalPaise', label: 'Net of credits', kind: 'money' }, status('state')]),
    ],
  }),
  screen({
    path: '/approvals', title: 'Approvals', menu: undefined, roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const approvals = await api.listApprovals(actor, { status: 'pending', outletId: here.outletId })
      return { ...here, approvals, approvalOptions: approvals.map((a) => ({ value: a.id, label: `${a.kind} · ${rs(a.amountPaise)} · ${a.reason}` })) }
    },
    sections: (data) => [
      ...picker('/approvals', data),
      table('Waiting for a manager', 'approvals', [{ key: 'kind', label: 'Kind' }, { key: 'amountPaise', label: 'Amount', kind: 'money' }, { key: 'reason', label: 'Reason' }, { key: 'requestedAt', label: 'Asked', kind: 'when' }, { key: 'id', label: 'Id', kind: 'code' }]),
      form('Approve', '/approval/decide', [select('approvalId', 'Request', 'approvalOptions'), hidden('decision', 'approve'), field('note', 'Note', 'text', true)]),
      form('Reject', '/approval/decide', [select('approvalId', 'Request', 'approvalOptions'), hidden('decision', 'reject'), field('note', 'Note', 'text', true)]),
    ],
  }),
  screen({
    path: '/postings', title: 'Posting queue', menu: undefined, roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const postings = await api.listPostings(actor, { outletId: here.outletId })
      return { ...here, postings, postingOptions: postings.map((x) => ({ value: String(x.id), label: `${x.number} · ${x.sourceKind} · ${x.status}` })) }
    },
    sections: (data) => [
      ...picker('/postings', data),
      table('Not yet in the books', 'postings', [{ key: 'number', label: 'Document', kind: 'code' }, { key: 'sourceKind', label: 'Kind' }, status(), { key: 'exceptionCode', label: 'Reason' }, { key: 'attempts', label: 'Tries' }, { key: 'nextTryAt', label: 'Next try', kind: 'when' }, { key: 'id', label: 'Id', kind: 'code' }]),
      form('Retry', '/posting/retry', [select('postingId', 'Document', 'postingOptions')]),
      form('Retry on a date', '/posting/retry-on-date', [select('postingId', 'Document', 'postingOptions'), field('date', 'Post on', 'date'), field('reason', 'Reason (10 to 300 characters)', 'textarea')], ADMIN),
    ],
  }),
  screen({
    path: '/offline', title: 'Offline billing', menu: 'Offline', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const leases = await api.listLeases(actor, { outletId: here.outletId })
      return { ...here, leases, flagged: await api.listFlagged(actor, { outletId: here.outletId }),
        leaseOptions: leases.filter((l) => l.releasable).map((l) => ({ value: String(l.id), label: `${l.register} · ${l.holder}${l.status === 'closed' ? ' (ended): release only if its computer still shows unsent bills' : l.status === 'released' ? ' (released): again only if the number given was too low' : ''}` })) }
    },
    sections: (data) => [
      ...picker('/offline', data),
      table('Leases', 'leases', [{ key: 'register', label: 'Register' }, { key: 'holder', label: 'Holder' }, status(), { key: 'armedAt', label: 'Armed', kind: 'when' }, { key: 'renewedAt', label: 'Renewed', kind: 'when' }, { key: 'bills', label: 'Bills' }, { key: 'lastSeq', label: 'Last number' }]),
      table('Flagged offline bills', 'flagged', [{ key: 'number', label: 'Bill', kind: 'code', href: '/m/pos/bills?billId={id}' }, { key: 'businessDate', label: 'Date', kind: 'date' }, { key: 'totalPaise', label: 'Total', kind: 'money' }, { key: 'flags', label: 'Flags' }, { key: 'note', label: 'Note' }]),
      form('Release a lost desktop', '/offline/release', [select('leaseId', 'Lease', 'leaseOptions'), field('lastPrintedSeq', 'Last bill number you know was printed', 'number', false,
        'The highest number on the paper of this register with E before the first dash. All numbers up to 500 past it are set aside, for good. Bills a computer printed before are still accepted if it comes back.'),
        field('restored', 'The server was restored from a backup', 'checkbox', true), field('reason', 'Reason (10 to 300 characters)', 'textarea')]),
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
      // An ingredient that is no longer offered stays in the list, or saving the recipe again would drop it.
      const kept = recipe.filter((l) => !choices.items.some((i) => i.id === l.financeItemId)).map((l) => ({ id: String(l.financeItemId), label: `${l.name} (${l.code}, not in use)` }))
      return { ...here, targetKind, targetId, targets: choices.targets, stockOptions: options(choices.items), recipeOptions: options([...choices.items, ...kept]), stockIds: choices.items, recipe, low,
        recipeRows: recipe.map((l) => ({ financeItemId: l.financeItemId, qty: String(Number(l.qtyMilli) / 1000), uom: l.uom })) }
    },
    sections: (data) => [
      ...picker('/stock', data),
      table('Low stock', 'low', [{ key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Held (thousandths)' }, { key: 'reorderLevelMilli', label: 'Reorder at (thousandths)' }]),
      table('Recipes', 'targets', [{ key: 'name', label: 'Sold as (open to edit)', href: `/m/pos/stock?targetKind={kind}&targetId={id}${keep(data)}` }, { key: 'kind', label: 'Kind' }, { key: 'lines', label: 'Ingredients' }]),
      ...(data.targetId ? [
        table('This recipe', 'recipe', [{ key: 'name', label: 'Ingredient' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'uom', label: 'Unit' }]),
        form('Save recipe', '/recipe/save', [hidden('targetKind', String(data.targetKind)), hidden('targetId', String(data.targetId)), { name: 'lines', label: 'Ingredients', kind: 'lines', value: 'recipeRows', lineCount: Math.min((data.recipe as unknown[]).length + 4, 30), columns: stockColumns('recipeOptions', 'Quantity') }]),
        // A grid with every row blank posts nothing, so clearing has its own button.
        form('Clear this recipe', '/recipe/save', [hidden('targetKind', String(data.targetKind)), hidden('targetId', String(data.targetId)), hidden('lines', ',')]),
      ] : []),
      table('Stock items', 'stockIds', [{ key: 'label', label: 'Item' }, { key: 'id', label: 'Id', kind: 'code' }]),
      form('Record wastage', '/wastage/record', [...inOutlet(data), select('financeItemId', 'Item', 'stockOptions'), field('qty', 'Quantity'), field('uom', 'Unit (blank: the item own unit)', 'text', true), field('reason', 'Reason')]),
      form('Stock count', '/stock/count', [...inOutlet(data), { name: 'lines', label: 'Counted', kind: 'lines', lineCount: Math.min(Math.max((data.stockIds as unknown[]).length, 6), 200), columns: stockColumns('stockOptions', 'Counted') }]),
    ],
  }),
  screen({
    path: '/reports', title: 'POS reports', menu: 'POS reports', roles: [...STAFF],
    load: async (actor, request) => {
      const here = await at(actor, request)
      const r = { ...range(request), outletId: here.outletId }
      // Every register of the outlets shown, each named with its outlet: the first of every outlet is "Till 1" (NEW-2784).
      const registers: { id: string; label: string }[] = []
      for (const outletId of here.outletId === 'all' ? here.outlets.map((o) => o.id) : [here.outletId]) {
        const got = await api.getOutlet(actor, { outletId })
        registers.push(...got.registers.map((x) => ({ id: x.id, label: `${got.outlet.name} · ${x.code} ${x.name}` })))
      }
      const series = await api.seriesReport(actor, { registerId: r.registerId, outletId: r.outletId })
      return { ...here, ...r, registerOptions: options(registers), sales: await api.salesReport(actor, r), items: await api.itemsReport(actor, r), tenders: (await api.tendersReport(actor, r)).methods, tax: await api.taxReport(actor, r), series,
        seriesRanges: series.flatMap((s) => s.ranges.map((g) => ({ outlet: s.outlet, register: s.register, series: s.series, scope: s.scope, ...g }))),
        seriesOptions: choice(['bill', 'credit']), stock: await api.stockReport(actor, { outletId: r.outletId }), foodCost: (await api.foodCostReport(actor, r)).items, wastage: await api.wastageReport(actor, r), loyalty: [await api.loyaltyReport(actor, { from: r.from, to: r.to, outletId: r.outletId })] }
    },
    sections: (data) => [
      ...picker('/reports', data),
      { ...form('Date range', '/reports', [...inOutlet(data), field('from', 'From', 'date', true), field('to', 'To', 'date', true), { ...select('registerId', 'Register', 'registerOptions', true), ...(data.registerId ? { value: String(data.registerId) } : {}) }]), method: 'GET' as const },
      table('Sales', 'sales', [{ key: 'date', label: 'Date', kind: 'date' }, { key: 'channel', label: 'Channel' }, { key: 'register', label: 'Register' }, { key: 'bills', label: 'Bills' }, { key: 'totalPaise', label: 'Total', kind: 'money' }, { key: 'creditPaise', label: 'Credits', kind: 'money' }, { key: 'netOfCreditsPaise', label: 'Net of credits', kind: 'money' }]),
      table('Items', 'items', [{ key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'netPaise', label: 'Value', kind: 'money' }]),
      table('Tenders', 'tenders', [{ key: 'date', label: 'Date', kind: 'date' }, { key: 'register', label: 'Register' }, { key: 'method', label: 'Method' }, { key: 'amountPaise', label: 'Amount', kind: 'money' }, { key: 'unmatched', label: 'Unmatched' }]),
      table('Tax', 'tax', [{ key: 'component', label: 'Component' }, { key: 'rateBp', label: 'Rate (basis points)' }, { key: 'taxablePaise', label: 'Taxable', kind: 'money' }, { key: 'taxPaise', label: 'Tax', kind: 'money' }]),
      table('Number series', 'series', [{ key: 'outlet', label: 'Outlet' }, { key: 'register', label: 'Register' }, { key: 'series', label: 'Series' }, { key: 'scope', label: 'Year' }, { key: 'last', label: 'Last number' }]),
      table('Set-aside numbers and gaps', 'seriesRanges', [{ key: 'outlet', label: 'Outlet' }, { key: 'register', label: 'Register' }, { key: 'series', label: 'Series' }, { key: 'scope', label: 'Year' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'what', label: 'What' }, { key: 'date', label: 'Date', kind: 'date' }, { key: 'person', label: 'By' }, { key: 'reason', label: 'Reason' }]),
      form('Move a series forward after a restore', '/series/move', [select('registerId', 'Register', 'registerOptions'), select('series', 'Series', 'seriesOptions'), field('year', 'Year as on the paper, such as 2627'),
        field('lastPrintedSeq', 'Last number on the paper', 'number', false, 'Only for online bills and credit notes (no E before the first dash), after a restore from a backup. The numbers passed stay unused for good.'), field('manyNumbers', 'Skip more than 500 numbers', 'checkbox', true), field('reason', 'Reason (10 to 300 characters)', 'textarea')], ADMIN),
      table('Food cost', 'foodCost', [{ key: 'name', label: 'Item' }, { key: 'netSalesPaise', label: 'Net sales', kind: 'money' }, { key: 'consumptionPaise', label: 'Ingredients used', kind: 'money' }, { key: 'foodCostPct', label: 'Food cost %' }]),
      table('Stock in the store', 'stock', [{ key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'valuePaise', label: 'Value', kind: 'money' }, { key: 'low', label: 'Low', kind: 'bool' }]),
      table('Wastage', 'wastage', [{ key: 'date', label: 'Date', kind: 'date' }, { key: 'name', label: 'Item' }, { key: 'qtyMilli', label: 'Quantity (thousandths)' }, { key: 'valuePaise', label: 'Value', kind: 'money' }, { key: 'reason', label: 'Reason' }]),
      table('Loyalty points', 'loyalty', [{ key: 'earned', label: 'Earned' }, { key: 'redeemed', label: 'Redeemed' }, { key: 'expired', label: 'Expired' }, { key: 'outstandingPoints', label: 'Outstanding' }]),
    ],
  }),
]
