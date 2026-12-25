import * as z from 'zod'
import type { PluginActor, PluginColumn, PluginField, PluginForm, PluginPage, PluginSection, PluginTable } from '@campusos/module-framework'
import { formatPaise } from '@campusos/money'
import { FinanceError, fiscalBounds, getSettings, listAccounts, listCostCenters, listFunds, listParties } from '../api'
import { ADMIN, OFFICE, as } from './kit'

export const ROOT = '/m/finance'
export const reportLinks = [
  { label: 'Trial balance', href: `${ROOT}/reports/trial-balance`, description: 'Opening balances and period movements' },
  { label: 'Income and expenditure', href: `${ROOT}/reports/income-expenditure`, description: 'The period result, with prior-year comparison' },
  { label: 'Balance sheet', href: `${ROOT}/reports/balance-sheet`, description: 'Assets, liabilities and funds on a date' },
  { label: 'Receipts, payments and cash flow', href: `${ROOT}/reports/cash`, description: 'Cash movements by head or activity' },
  { label: 'General ledger', href: `${ROOT}/reports/general-ledger`, description: 'Each posting and its running balance' },
  { label: 'Day book', href: `${ROOT}/reports/day-book`, description: 'Journal entries and their lines' },
]
export const money = (key: string, label: string): PluginColumn => ({ key, label, kind: 'money' })
export const pick = (name: string, label: string, options: PluginField['options'], value?: string, optional = true): PluginField => ({ name, label, kind: 'select', options, value, optional })
export const values = (items: readonly string[]) => items.map(value => ({ value, label: value.replaceAll('_', ' ') }))
export const reportTable = (title: string, rows: string, columns: PluginColumn[], extra: Partial<PluginTable> = {}): PluginTable => ({ kind: 'table', title, rows, columns, fixedOrder: true, pageSize: 100, empty: 'No postings for these filters.', ...extra })
export const action = (title: string, path: string, fields: PluginField[]): PluginForm => ({ kind: 'form', title, submit: title, path, fields, roles: ADMIN })

export function screen<Data extends Record<string, unknown>>(definition: Omit<PluginPage, 'load' | 'sections'> & {
  load: (actor: PluginActor, request: Request) => Promise<Data>
  sections: (data: Data) => PluginSection[]
}): PluginPage {
  return { ...definition, sections: data => definition.sections(data as Data) }
}

/** The calendar day in the institution's time zone, so a report opened just after local midnight is already on the new day. */
export function localDay(timeZone: string, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const date = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${date.year}-${date.month}-${date.day}`
}

export async function reportContext(actor: PluginActor, request: Request) {
  const query = Object.fromEntries(new URL(request.url).searchParams)
  const [settings, accounts, funds, costCenters] = await Promise.all([getSettings(as(actor)), listAccounts(as(actor)), listFunds(as(actor)), listCostCenters(as(actor))])
  const today = localDay(settings.timeZone)
  const from = z.iso.date().parse(query.from || `${today.slice(0, 8)}01`)
  const to = z.iso.date().parse(query.to || today)
  const on = z.iso.date().parse(query.on || today)
  if (from > to) throw new FinanceError(400, 'date_order', 'The start date must not be after the end date.')
  for (const key of ['fundId', 'partyId'] as const) z.uuid().optional().parse(query[key] || undefined) // a blank select is no filter
  return { query, from, to, on, today, settings, admin: ADMIN.includes(actor.role),
    accountOptions: accounts.map(account => ({ value: account.id, label: `${account.code} · ${account.name}${account.isGroup ? ' (group)' : ''}` })),
    fundOptions: funds.map(fund => ({ value: fund.id, label: `${fund.code} · ${fund.name}` })),
    costCenterOptions: costCenters.map(center => ({ value: center.code, label: `${center.code} · ${center.name}` })),
  }
}

export async function partyChoices(actor: PluginActor) {
  return (await listParties(as(actor), {})).map(party => ({ value: party.id, label: `${party.code} · ${party.name}` }))
}

type Period = { from: string; to: string; on: string; query: Record<string, string> }
type Totals = Record<'debitPaise' | 'creditPaise' | 'closingDebitPaise' | 'closingCreditPaise', number>
export const filters = (path: string, data: Period, extra: PluginField[] = [], point = false): PluginForm => ({
  kind: 'form', title: 'Report filters', submit: 'Update report', path, method: 'GET', roles: OFFICE,
  fields: [...(point ? [{ name: 'on', label: 'As of', kind: 'date' as const, value: data.on }] : [{ name: 'from', label: 'From', kind: 'date' as const, value: data.from }, { name: 'to', label: 'To', kind: 'date' as const, value: data.to }]), ...extra],
})
export const fundFilter = (data: Period) => pick('fundId', 'Fund', 'fundOptions', data.query.fundId)
export const costFilter = (data: Period) => pick('costCenter', 'Cost centre', 'costCenterOptions', data.query.costCenter)
export const csv = (report: string, query: Record<string, string>): PluginSection => ({ kind: 'links', links: [{ label: 'Download CSV', href: `/api/v1/modules/finance/reports/export.csv?${new URLSearchParams({ ...query, report })}` }] })
export const treeColumns: PluginColumn[] = [{ key: 'code', label: 'Code', kind: 'code', indent: 'depth' }, { key: 'name', label: 'Account' }]
export const withLedger = <Row extends { isGroup: boolean }>(rows: Row[]) => rows.map(row => ({ ...row, ledgerLabel: row.isGroup ? '' : 'View ledger' }))
// The drill-down carries the period and the fund and cost-centre filters, so the ledger opens on the same slice.
export const ledgerColumn = (data: Period): PluginColumn => ({ key: 'ledgerLabel', label: 'Ledger', href: `${ROOT}/reports/general-ledger?accountId={id}&from=${data.from}&to=${data.to}${(['fundId', 'costCenter'] as const).map(key => data.query[key] ? `&${key}=${encodeURIComponent(data.query[key]!)}` : '').join('')}` })

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10) // locale-ok: calendar sums on the institution's own day, held as UTC
const at = (year: number, month: number, date: number) => Date.UTC(year, month - 1, date)

type Years = { current?: { startsOn: string }; last?: { startsOn: string; endsOn: string } }

/** Period shortcuts for a report. Months and quarters follow the institution's financial year (April to March by default); "this" ones run to today, "last" ones are whole. */
export function periodPresets(today: string, startMonth: number, years: Years = {}) {
  const [y, m] = today.split('-').map(Number) as [number, number]
  const fy = fiscalBounds(startMonth, today)
  const lastFy = fiscalBounds(startMonth, day(at(fy.startYear, startMonth, 0)))
  // The institution's own year rows win over the calendar grid: a hand-made long first year does not start in April.
  const quarterIndex = Math.floor((y * 12 + m - (fy.startYear * 12 + startMonth)) / 3)
  const quarterStart = at(fy.startYear, startMonth + 3 * quarterIndex, 1)
  return [
    { label: 'This month', from: `${today.slice(0, 8)}01`, to: today },
    { label: 'Last month', from: day(at(y, m - 1, 1)), to: day(at(y, m, 0)) },
    { label: 'This quarter', from: day(quarterStart), to: today },
    { label: 'This financial year', from: years.current?.startsOn ?? fy.startsOn, to: today },
    { label: 'Last financial year', from: (years.last ?? lastFy).startsOn, to: (years.last ?? lastFy).endsOn },
  ]
}

/** The shortcuts as a links section; each keeps the fund and cost-centre filters and marks the one that matches the period shown. */
export const presetLinks = (path: string, data: Period & { today: string; settings: { fiscalYearStartMonth: number }; years?: Years }): PluginSection => {
  const presets = periodPresets(data.today, data.settings.fiscalYearStartMonth, data.years)
  // Two presets can span the same dates (the first day of a quarter); only the first is current.
  const current = presets.findIndex(({ from, to }) => from === data.from && to === data.to)
  return {
    kind: 'links',
    title: 'Period', // names the landmark, so it stays unique beside the CSV link's
    links: presets.map(({ label, from, to }, index) => ({
      label, active: index === current,
      href: `${ROOT}${path}?${new URLSearchParams({ ...(data.query.fundId ? { fundId: data.query.fundId } : {}), ...(data.query.costCenter ? { costCenter: data.query.costCenter } : {}), from, to })}`,
    })),
  }
}

/** A fund or cost-centre view takes only the lines that carry that tag (a receivable or bank line has none), so it need not balance. */
export const sliceNote = (): { kind: 'note'; tone: 'info'; text: string } => ({ kind: 'note', tone: 'info', text: 'A fund or cost-centre slice need not balance; clear the filter to check the books.' })

/** Debits against credits, in whole paise, for the period's movement and for closing. */
export function balanceNote(totals: Totals): { kind: 'note'; tone: 'info' | 'warn'; text: string } {
  const gaps = [['in the period movement', totals.debitPaise - totals.creditPaise], ['at closing', totals.closingDebitPaise - totals.closingCreditPaise]] as const
  const off = gaps.filter(([, gap]) => gap !== 0)
  if (!off.length) return { kind: 'note', tone: 'info', text: 'Balanced: total debits equal total credits, for the period movement and at closing.' }
  return { kind: 'note', tone: 'warn', text: `Out of balance by ${off.map(([where, gap]) => `${formatPaise(Math.abs(gap))} ${where}`).join(' and ')}. Investigate before relying on this report.` }
}
