import { csvCell } from '@campusos/module-framework'
import { withTenant } from '@campusos/db'
import { logSensitiveRead } from '@campusos/db/sensitive-reads'
import { auditReg, requireAdmin, GAP, MODULE, type Actor } from './common'
import { RegulatorError } from './errors'

/**
 * What every return is made of (decision 2181): tables computed on read, one CSV each, and a cell the system cannot
 * fill holding the gap marker.
 */
export interface ReturnTable {
  id: string
  title: string
  dcfRef: string
  columns: string[]
  rows: (string | number)[][]
  /** Set on a table that names people: whom each download reads (decision 2162). Never served. */
  subjects?: { subjectId: string | null; entity: string; entityId: string }[]
}

export const staffSubject = (s: { id: string; user_id: string | null }) => ({ subjectId: s.user_id, entity: 'regulator_staff_facts', entityId: s.id })

export { GAP }

/** CRLF, header row first, every cell through `csvCell`. */
export function toCsv(t: ReturnTable): string {
  return [t.columns, ...t.rows].map((r) => r.map((c) => csvCell(String(c))).join(',')).join('\r\n') + '\r\n'
}

/** One table as a download. Audits `return.exported` with what was exported, never with a row. */
export async function exportTable(actor: Actor, ret: string, tables: ReturnTable[], tableId: string, year: number, asOn?: string): Promise<{ bytes: Uint8Array; name: string }> {
  const tenant = requireAdmin(actor)
  const t = tables.find((x) => x.id === tableId)
  if (!t) throw new RegulatorError(404, 'not_found', 'no such table in this return')
  await withTenant(tenant, async (tx) => {
    await auditReg(tx, actor, tenant, 'return.exported', 'regulator_return', tableId, `Exported ${ret} ${tableId}`, { return: ret, table: tableId, year, asOn, rows: t.rows.length })
    // One row a person, so each can see who read their record (NEW-1602).
    for (const s of t.subjects ?? []) {
      if (s.subjectId !== actor.id) await logSensitiveRead(tx, { institutionId: tenant, readerId: actor.id, ...s, moduleId: MODULE, kind: 'regulator.facts', purpose: 'statutory return' })
    }
  })
  return { bytes: new TextEncoder().encode(toCsv(t)), name: `${ret}-${year}-${tableId}.csv` }
}

// --- category by gender grids ---------------------------------------------------

/** General counts `general` and `ews`; the EWS column counts `ews` only, as the DCF headings say (NEW-1200). */
export const CATEGORIES = ['General', 'EWS (out of General)', 'SC', 'ST', 'OBC', 'Unrecorded'] as const
export const GENDERS = ['Male', 'Female', 'Transgender', 'Unrecorded'] as const

export const gridColumns = (): string[] => CATEGORIES.flatMap((c) => GENDERS.map((g) => `${c}: ${g}`))

const genderIx = (g: string | null) => (g === 'M' ? 0 : g === 'F' ? 1 : g === 'T' ? 2 : 3)

/** A person counted into the category by gender grid. */
export function addToGrid(cells: number[], category: string | null, gender: string | null): void {
  const g = genderIx(gender)
  const bump = (c: number) => cells[c * 4 + g]!++
  if (category === 'general') bump(0)
  else if (category === 'ews') {
    bump(0)
    bump(1)
  }
  else if (category === 'sc') bump(2)
  else if (category === 'st') bump(3)
  else if (category === 'obc') bump(4)
  else bump(5)
}

export const newGrid = (): number[] => Array(CATEGORIES.length * GENDERS.length).fill(0)

/** The four row kinds every DCF block repeats. */
export const ROW_KINDS = ['Total', 'PwBD', 'Muslim minority', 'Other minority'] as const
const OTHER_MINORITY = new Set(['christian', 'sikh', 'buddhist', 'jain', 'parsi'])
export const inRowKind = (kind: (typeof ROW_KINDS)[number], f: { pwbd: boolean; religion: string | null }): boolean =>
  kind === 'Total' || (kind === 'PwBD' && f.pwbd) || (kind === 'Muslim minority' && f.religion === 'muslim') || (kind === 'Other minority' && !!f.religion && OTHER_MINORITY.has(f.religion))

/** The "gaps" table every return ends with: each thing the system cannot fill and where the officer gets it. */
export const gapsTable = (items: [string, string][]): ReturnTable => ({
  id: 'gaps',
  title: 'Not held in CampusOS',
  dcfRef: 'gaps',
  columns: ['Item', 'Where to get it'],
  rows: items,
})
