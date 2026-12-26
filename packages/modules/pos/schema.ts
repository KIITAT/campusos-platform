import { sql } from 'drizzle-orm'
import { bigint, boolean, date, integer, jsonb, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { idempotencyKeysTable, tenantPolicy } from '@campusos/db'

// Generated from migrations/0000_restaurant_pos.sql; this file only names the columns queries touch.
// The CHECK constraints, composite foreign keys, immutability triggers, series guards and the DPDP hooks live in the migration.

export const posOutlets = pgTable('pos_outlets', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  address: text('address'),
  fssaiNo: text('fssai_no'),
  seriesPrefix: text('series_prefix').notNull().default('PS'),
  taxProfile: text('tax_profile').notNull().default('regular_5_no_itc'),
  taxTemplateId: uuid('tax_template_id'),
  walkinPartyId: uuid('walkin_party_id'),
  warehouseId: uuid('warehouse_id'),
  costCenter: text('cost_center'),
  cashAccountId: uuid('cash_account_id'),
  upiAccountId: uuid('upi_account_id'),
  cardAccountId: uuid('card_account_id'),
  approvalThresholdPaise: bigint('approval_threshold_paise', { mode: 'number' }).notNull().default(0),
  maxDiscountBp: integer('max_discount_bp').notNull().default(5000),
  billFooter: text('bill_footer'),
  loyaltyEnabled: boolean('loyalty_enabled').notNull().default(false),
  earnPointsPer100Rupees: integer('earn_points_per_100_rupees').notNull().default(1),
  redeemValuePaise: integer('redeem_value_paise').notNull().default(100),
  minRedeemPoints: integer('min_redeem_points').notNull().default(10),
  maxRedeemBp: integer('max_redeem_bp').notNull().default(5000),
  pointsExpiryDays: integer('points_expiry_days'),
  pricesIncludeTax: boolean('prices_include_tax').notNull().default(false),
  qrOrdering: boolean('qr_ordering').notNull().default(false),
  offlineEnabled: boolean('offline_enabled').notNull().default(false),
  cogsAccountId: uuid('cogs_account_id'),
  wastageAccountId: uuid('wastage_account_id'),
  kdsWarnMinutes: integer('kds_warn_minutes').notNull().default(10),
  kdsLateMinutes: integer('kds_late_minutes').notNull().default(20),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_outlets')])

export const posRegisters = pgTable('pos_registers', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  seriesCode: text('series_code').notNull(),
  active: boolean('active').notNull().default(true),
}, () => [tenantPolicy('pos_registers')])

export const posStaff = pgTable('pos_staff', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  userId: text('user_id').notNull(),
  capability: text('capability').notNull(),
  appointedBy: text('appointed_by'),
  appointedAt: timestamp('appointed_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [tenantPolicy('pos_staff'), index('pos_staff_user').on(t.institutionId, t.userId)])

export const posFloors = pgTable('pos_floors', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  name: text('name').notNull(),
  position: integer('position').notNull().default(0),
  active: boolean('active').notNull().default(true),
}, () => [tenantPolicy('pos_floors')])

export const posTables = pgTable('pos_tables', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  floorId: uuid('floor_id').notNull(),
  code: text('code').notNull(),
  seats: integer('seats').notNull().default(2),
  active: boolean('active').notNull().default(true),
  qrTokenHash: text('qr_token_hash'),
  qrRotatedAt: timestamp('qr_rotated_at', { withTimezone: true }),
}, () => [tenantPolicy('pos_tables')])

export const posRecipeLines = pgTable('pos_recipe_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  targetKind: text('target_kind').notNull(),
  targetId: uuid('target_id').notNull(),
  financeItemId: uuid('finance_item_id').notNull(),
  qtyMilli: bigint('qty_milli', { mode: 'number' }).notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_recipe_lines')])

export const posBillConsumption = pgTable('pos_bill_consumption', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  billId: uuid('bill_id').notNull(),
  orderLineId: uuid('order_line_id').notNull(),
  financeItemId: uuid('finance_item_id').notNull(),
  qtyMilli: bigint('qty_milli', { mode: 'number' }).notNull(),
}, () => [tenantPolicy('pos_bill_consumption')])

export const posWastage = pgTable('pos_wastage', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  financeItemId: uuid('finance_item_id').notNull(),
  qtyMilli: bigint('qty_milli', { mode: 'number' }).notNull(),
  reason: text('reason').notNull(),
  businessDate: date('business_date').notNull(),
  recordedBy: text('recorded_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_wastage')])

export const posStockCounts = pgTable('pos_stock_counts', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  businessDate: date('business_date').notNull(),
  countedBy: text('counted_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_stock_counts')])

export const posStockCountLines = pgTable('pos_stock_count_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  countId: uuid('count_id').notNull(),
  financeItemId: uuid('finance_item_id').notNull(),
  qtyMilli: bigint('qty_milli', { mode: 'number' }).notNull(),
  diffMilli: bigint('diff_milli', { mode: 'number' }).notNull(),
}, () => [tenantPolicy('pos_stock_count_lines')])

export const posTableOrders = pgTable('pos_table_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  tableId: uuid('table_id').notNull(),
  status: text('status').notNull().default('pending'),
  lines: jsonb('lines').notNull(),
  guestName: text('guest_name'),
  refHash: text('ref_hash').notNull(),
  orderId: uuid('order_id'),
  decidedBy: text('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  rejectReason: text('reject_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_table_orders')])

export const posStations = pgTable('pos_stations', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  active: boolean('active').notNull().default(true),
}, () => [tenantPolicy('pos_stations')])

export const posMenuItems = pgTable('pos_menu_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  category: text('category').notNull(),
  pricePaise: bigint('price_paise', { mode: 'number' }).notNull(),
  stationId: uuid('station_id').notNull(),
  taxTemplateId: uuid('tax_template_id'),
  hsnSac: text('hsn_sac').notNull().default('9963'),
  financeItemId: uuid('finance_item_id'),
  description: text('description'),
  diet: text('diet'),
  active: boolean('active').notNull().default(true),
  position: integer('position').notNull().default(0),
  rev: integer('rev').notNull().default(1),
}, () => [tenantPolicy('pos_menu_items')])

export const posVariants = pgTable('pos_variants', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  itemId: uuid('item_id').notNull(),
  name: text('name').notNull(),
  pricePaise: bigint('price_paise', { mode: 'number' }).notNull(),
  financeItemId: uuid('finance_item_id'),
  active: boolean('active').notNull().default(true),
  rev: integer('rev').notNull().default(1),
}, () => [tenantPolicy('pos_variants')])

export const posModifierGroups = pgTable('pos_modifier_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  name: text('name').notNull(),
  minSelect: integer('min_select').notNull().default(0),
  maxSelect: integer('max_select').notNull().default(1),
  active: boolean('active').notNull().default(true),
  rev: integer('rev').notNull().default(1),
}, () => [tenantPolicy('pos_modifier_groups')])

export const posModifiers = pgTable('pos_modifiers', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  groupId: uuid('group_id').notNull(),
  name: text('name').notNull(),
  deltaPaise: bigint('delta_paise', { mode: 'number' }).notNull().default(0),
  active: boolean('active').notNull().default(true),
  rev: integer('rev').notNull().default(1),
}, () => [tenantPolicy('pos_modifiers')])

export const posItemGroups = pgTable('pos_item_groups', {
  institutionId: uuid('institution_id').notNull(),
  itemId: uuid('item_id').notNull(),
  groupId: uuid('group_id').notNull(),
}, () => [tenantPolicy('pos_item_groups')])

export const posCombos = pgTable('pos_combos', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  pricePaise: bigint('price_paise', { mode: 'number' }).notNull(),
  active: boolean('active').notNull().default(true),
  rev: integer('rev').notNull().default(1),
}, () => [tenantPolicy('pos_combos')])

export const posComboComponents = pgTable('pos_combo_components', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  comboId: uuid('combo_id').notNull(),
  itemId: uuid('item_id').notNull(),
  variantId: uuid('variant_id'),
  qty: integer('qty').notNull(),
  sharePaise: bigint('share_paise', { mode: 'number' }).notNull(),
}, () => [tenantPolicy('pos_combo_components')])

export const posMenuHistory = pgTable('pos_menu_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  entity: text('entity').notNull(),
  entityId: uuid('entity_id').notNull(),
  rev: integer('rev').notNull(),
  snapshot: jsonb('snapshot').notNull(),
  changedBy: text('changed_by'),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_menu_history')])

export const posGuests = pgTable('pos_guests', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  phoneNorm: text('phone_norm').notNull(),
  name: text('name'),
  email: text('email'),
  userId: text('user_id'),
  loyaltyConsent: boolean('loyalty_consent').notNull().default(false),
  loyaltyConsentAt: timestamp('loyalty_consent_at', { withTimezone: true }),
  loyaltyConsentBy: text('loyalty_consent_by'),
  marketingConsent: boolean('marketing_consent').notNull().default(false),
  marketingConsentAt: timestamp('marketing_consent_at', { withTimezone: true }),
  marketingConsentBy: text('marketing_consent_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_guests')])

export const posLoyaltyLedger = pgTable('pos_loyalty_ledger', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  guestId: uuid('guest_id').notNull(),
  kind: text('kind').notNull(),
  points: integer('points').notNull(),
  billId: uuid('bill_id'),
  creditId: uuid('credit_id'),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_loyalty_ledger')])

export const posSessions = pgTable('pos_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  registerId: uuid('register_id').notNull(),
  openedBy: text('opened_by').notNull(),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  businessDate: date('business_date').notNull(),
  openingFloatPaise: bigint('opening_float_paise', { mode: 'number' }).notNull(),
  status: text('status').notNull().default('open'),
  countedCashPaise: bigint('counted_cash_paise', { mode: 'number' }),
  expectedCashPaise: bigint('expected_cash_paise', { mode: 'number' }),
  variancePaise: bigint('variance_paise', { mode: 'number' }),
  countedBy: text('counted_by'),
  countedAt: timestamp('counted_at', { withTimezone: true }),
  varianceReason: text('variance_reason'),
  varianceApprovedBy: text('variance_approved_by'),
  closedBy: text('closed_by'),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  closeWarnings: jsonb('close_warnings'),
}, () => [tenantPolicy('pos_sessions')])

export const posCashMovements = pgTable('pos_cash_movements', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  sessionId: uuid('session_id').notNull(),
  kind: text('kind').notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  reason: text('reason').notNull(),
  byUser: text('by_user').notNull(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_cash_movements')])

export const posOrders = pgTable('pos_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  openedSessionId: uuid('opened_session_id'),
  channel: text('channel').notNull(),
  tableId: uuid('table_id'),
  covers: integer('covers'),
  status: text('status').notNull().default('open'),
  version: integer('version').notNull().default(1),
  businessDate: date('business_date').notNull(),
  orderNo: integer('order_no').notNull(),
  guestId: uuid('guest_id'),
  guestName: text('guest_name'),
  guestPhone: text('guest_phone'),
  guestAddress: text('guest_address'),
  promisedAt: timestamp('promised_at', { withTimezone: true }),
  deliveryState: text('delivery_state'),
  discountBp: integer('discount_bp').notNull().default(0),
  discountKind: text('discount_kind'),
  discountApprovalId: uuid('discount_approval_id'),
  loyaltyPoints: integer('loyalty_points').notNull().default(0),
  pricesIncludeTax: boolean('prices_include_tax').notNull().default(false),
  discountAmountPaise: bigint('discount_amount_paise', { mode: 'number' }).notNull().default(0),
  buyerPartyId: uuid('buyer_party_id'),
  cancelReason: text('cancel_reason'),
  cancelledBy: text('cancelled_by'),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_orders')])

export const posOrderLines = pgTable('pos_order_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  orderId: uuid('order_id').notNull(),
  seq: integer('seq').notNull(),
  menuItemId: uuid('menu_item_id'),
  variantId: uuid('variant_id'),
  comboId: uuid('combo_id'),
  comboGroup: uuid('combo_group'),
  name: text('name').notNull(),
  qty: integer('qty').notNull(),
  unitRatePaise: bigint('unit_rate_paise', { mode: 'number' }).notNull(),
  modifiers: jsonb('modifiers').notNull().default([]),
  note: text('note'),
  stationId: uuid('station_id').notNull(),
  taxTemplateId: uuid('tax_template_id'),
  hsnSac: text('hsn_sac').notNull(),
  financeItemId: uuid('finance_item_id'),
  itemRev: integer('item_rev').notNull().default(1),
  status: text('status').notNull().default('active'),
  kotSent: boolean('kot_sent').notNull().default(false),
  cancelSent: boolean('cancel_sent').notNull().default(false),
  tableOrderId: uuid('table_order_id'),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_order_lines')])

export const posKots = pgTable('pos_kots', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  orderId: uuid('order_id').notNull(),
  stationId: uuid('station_id').notNull(),
  businessDate: date('business_date').notNull(),
  kotNo: integer('kot_no').notNull(),
  kind: text('kind').notNull(),
  status: text('status').notNull().default('sent'),
  tableCode: text('table_code'),
  channel: text('channel').notNull(),
  orderNo: integer('order_no').notNull(),
  registerCode: text('register_code'),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  statusAt: timestamp('status_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_kots')])

export const posKotLines = pgTable('pos_kot_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  kotId: uuid('kot_id').notNull(),
  orderLineId: uuid('order_line_id').notNull(),
  action: text('action').notNull(),
  qty: integer('qty').notNull(),
  name: text('name').notNull(),
  detail: text('detail'),
}, () => [tenantPolicy('pos_kot_lines')])

export const posSeriesCounters = pgTable('pos_series_counters', {
  institutionId: uuid('institution_id').notNull(),
  series: text('series').notNull(),
  counterKey: uuid('counter_key').notNull(),
  scope: text('scope').notNull(),
  lastValue: integer('last_value').notNull(),
}, () => [tenantPolicy('pos_series_counters')])

export const posApprovals = pgTable('pos_approvals', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  kind: text('kind').notNull(),
  targetId: uuid('target_id').notNull(),
  binding: jsonb('binding').notNull(),
  bindingHash: text('binding_hash').notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  reason: text('reason').notNull(),
  status: text('status').notNull().default('pending'),
  requestedBy: text('requested_by').notNull(),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  decidedBy: text('decided_by'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decisionNote: text('decision_note'),
  usedAt: timestamp('used_at', { withTimezone: true }),
}, () => [tenantPolicy('pos_approvals')])

export const posCheckouts = pgTable('pos_checkouts', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  orderId: uuid('order_id').notNull(),
  orderVersion: integer('order_version').notNull(),
  sessionId: uuid('session_id').notNull(),
  registerId: uuid('register_id').notNull(),
  totalPaise: bigint('total_paise', { mode: 'number' }).notNull(),
  status: text('status').notNull().default('pending'),
  abandonReason: text('abandon_reason'),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
}, () => [tenantPolicy('pos_checkouts')])

export const posBills = pgTable('pos_bills', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  registerId: uuid('register_id').notNull(),
  sessionId: uuid('session_id').notNull(),
  orderId: uuid('order_id').notNull(),
  checkoutId: uuid('checkout_id').notNull(),
  number: text('number').notNull(),
  seriesScope: text('series_scope').notNull(),
  seq: integer('seq').notNull(),
  businessDate: date('business_date').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
  issuedBy: text('issued_by').notNull(),
  channel: text('channel').notNull(),
  orderNo: integer('order_no').notNull(),
  tableCode: text('table_code'),
  issuerName: text('issuer_name').notNull(),
  issuerGstin: text('issuer_gstin').notNull(),
  issuerAddress: text('issuer_address'),
  issuerStateCode: text('issuer_state_code').notNull(),
  fssaiNo: text('fssai_no').notNull(),
  placeOfSupply: text('place_of_supply').notNull(),
  discountBp: integer('discount_bp').notNull().default(0),
  discountPaise: bigint('discount_paise', { mode: 'number' }).notNull().default(0),
  netPaise: bigint('net_paise', { mode: 'number' }).notNull(),
  taxPaise: bigint('tax_paise', { mode: 'number' }).notNull(),
  roundingPaise: bigint('rounding_paise', { mode: 'number' }).notNull(),
  totalPaise: bigint('total_paise', { mode: 'number' }).notNull(),
  billFooter: text('bill_footer'),
  loyaltyPointsEarned: integer('loyalty_points_earned').notNull().default(0),
  loyaltyPointsRedeemed: integer('loyalty_points_redeemed').notNull().default(0),
  snapshotHash: text('snapshot_hash').notNull(),
  leaseId: uuid('lease_id'),
  offlineHash: text('offline_hash'),
  offlineIssuedAt: timestamp('offline_issued_at', { withTimezone: true }),
  offlineFlags: text('offline_flags').array().notNull().default(sql`'{}'`),
}, () => [tenantPolicy('pos_bills')])

export const posBillLines = pgTable('pos_bill_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  billId: uuid('bill_id').notNull(),
  seq: integer('seq').notNull(),
  name: text('name').notNull(),
  detail: text('detail'),
  hsnSac: text('hsn_sac').notNull(),
  qtyMilli: integer('qty_milli').notNull(),
  ratePaise: bigint('rate_paise', { mode: 'number' }).notNull(),
  discountBp: integer('discount_bp').notNull().default(0),
  taxablePaise: bigint('taxable_paise', { mode: 'number' }).notNull(),
  taxTemplateId: uuid('tax_template_id'),
  financeItemId: uuid('finance_item_id'),
}, () => [tenantPolicy('pos_bill_lines')])

export const posBillTaxes = pgTable('pos_bill_taxes', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  billId: uuid('bill_id').notNull(),
  templateId: uuid('template_id').notNull(),
  component: text('component').notNull(),
  rateBp: integer('rate_bp').notNull(),
  taxablePaise: bigint('taxable_paise', { mode: 'number' }).notNull(),
  taxPaise: bigint('tax_paise', { mode: 'number' }).notNull(),
}, () => [tenantPolicy('pos_bill_taxes')])

export const posTenders = pgTable('pos_tenders', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  billId: uuid('bill_id').notNull(),
  sessionId: uuid('session_id').notNull(),
  method: text('method').notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  changePaise: bigint('change_paise', { mode: 'number' }).notNull().default(0),
  reference: text('reference'),
  recordedBy: text('recorded_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  matchState: text('match_state').notNull().default('na'),
  matchedBy: text('matched_by'),
  matchedAt: timestamp('matched_at', { withTimezone: true }),
  matchNote: text('match_note'),
}, () => [tenantPolicy('pos_tenders')])

export const posCreditNotes = pgTable('pos_credit_notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  billId: uuid('bill_id').notNull(),
  registerId: uuid('register_id').notNull(),
  sessionId: uuid('session_id'),
  number: text('number').notNull(),
  seriesScope: text('series_scope').notNull(),
  seq: integer('seq').notNull(),
  businessDate: date('business_date').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
  issuedBy: text('issued_by').notNull(),
  approvalId: uuid('approval_id').notNull(),
  reason: text('reason').notNull(),
  netPaise: bigint('net_paise', { mode: 'number' }).notNull(),
  taxPaise: bigint('tax_paise', { mode: 'number' }).notNull(),
  roundingPaise: bigint('rounding_paise', { mode: 'number' }).notNull(),
  totalPaise: bigint('total_paise', { mode: 'number' }).notNull(),
  snapshotHash: text('snapshot_hash').notNull(),
}, () => [tenantPolicy('pos_credit_notes')])

export const posCreditLines = pgTable('pos_credit_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  creditId: uuid('credit_id').notNull(),
  billLineId: uuid('bill_line_id').notNull(),
  qtyMilli: integer('qty_milli').notNull(),
  taxablePaise: bigint('taxable_paise', { mode: 'number' }).notNull(),
}, () => [tenantPolicy('pos_credit_lines')])

export const posCreditTaxes = pgTable('pos_credit_taxes', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  creditId: uuid('credit_id').notNull(),
  templateId: uuid('template_id').notNull(),
  component: text('component').notNull(),
  rateBp: integer('rate_bp').notNull(),
  taxablePaise: bigint('taxable_paise', { mode: 'number' }).notNull(),
  taxPaise: bigint('tax_paise', { mode: 'number' }).notNull(),
}, () => [tenantPolicy('pos_credit_taxes')])

export const posRefunds = pgTable('pos_refunds', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  creditId: uuid('credit_id').notNull(),
  sessionId: uuid('session_id'),
  method: text('method').notNull(),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  status: text('status').notNull(),
  reference: text('reference'),
  recordedBy: text('recorded_by').notNull(),
  paidBy: text('paid_by'),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_refunds')])

export const posPostings = pgTable('pos_postings', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  sourceKind: text('source_kind').notNull(),
  sourceId: uuid('source_id').notNull(),
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  nextTryAt: timestamp('next_try_at', { withTimezone: true }).notNull().defaultNow(),
  exceptionCode: text('exception_code'),
  exceptionMessage: text('exception_message'),
  financeInvoiceId: uuid('finance_invoice_id'),
  financePaymentIds: uuid('finance_payment_ids').notNull().default(sql`'{}'::uuid[]`),
  postDateOverride: date('post_date_override'),
  overrideBy: text('override_by'),
  overrideReason: text('override_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  postedAt: timestamp('posted_at', { withTimezone: true }),
}, () => [tenantPolicy('pos_postings')])

export const posPrints = pgTable('pos_prints', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  subjectKind: text('subject_kind').notNull(),
  subjectId: uuid('subject_id').notNull(),
  copyNo: integer('copy_no').notNull(),
  printedBy: text('printed_by').notNull(),
  printedAt: timestamp('printed_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [tenantPolicy('pos_prints')])

export const posReceiptEmails = pgTable('pos_receipt_emails', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  billId: uuid('bill_id').notNull(),
  address: text('address'),
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  requestedBy: text('requested_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
}, () => [tenantPolicy('pos_receipt_emails')])

export const posIdempotencyKeys = idempotencyKeysTable('pos_idempotency_keys')

export const posOfflineLeases = pgTable('pos_offline_leases', {
  id: uuid('id').primaryKey(),
  institutionId: uuid('institution_id').notNull(),
  outletId: uuid('outlet_id').notNull(),
  registerId: uuid('register_id').notNull(),
  sessionId: uuid('session_id').notNull(),
  holderId: text('holder_id').notNull(),
  installId: uuid('install_id').notNull(),
  seriesScope: text('series_scope').notNull(),
  firstSeq: integer('first_seq').notNull(),
  status: text('status').notNull().default('active'),
  lastHash: text('last_hash').notNull(),
  armedAt: timestamp('armed_at', { withTimezone: true }).notNull().defaultNow(),
  renewedAt: timestamp('renewed_at', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  releasedBy: text('released_by'),
  releaseReason: text('release_reason'),
  releasedThrough: integer('released_through'),
}, () => [tenantPolicy('pos_offline_leases')])

export const posOfflineLost = pgTable('pos_offline_lost', {
  institutionId: uuid('institution_id').notNull(),
  leaseId: uuid('lease_id').notNull(),
  registerId: uuid('register_id').notNull(),
  seriesScope: text('series_scope').notNull(),
  seq: integer('seq').notNull(),
  declaredBy: text('declared_by').notNull(),
  declaredAt: timestamp('declared_at', { withTimezone: true }).notNull().defaultNow(),
  reason: text('reason').notNull(),
}, () => [tenantPolicy('pos_offline_lost')])

export const posSeriesSkips = pgTable('pos_series_skips', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  registerId: uuid('register_id').notNull(),
  series: text('series').notNull(),
  seriesScope: text('series_scope').notNull(),
  fromSeq: integer('from_seq').notNull(),
  toSeq: integer('to_seq').notNull(),
  declaredBy: text('declared_by').notNull(),
  declaredAt: timestamp('declared_at', { withTimezone: true }).notNull().defaultNow(),
  reason: text('reason').notNull(),
}, () => [tenantPolicy('pos_series_skips')])
