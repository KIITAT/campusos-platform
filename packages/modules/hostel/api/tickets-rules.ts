/**
 * Maintenance ticket rules that need no database (P2-22c, D1371 to D1375): levels, service times, the state machine
 * and who may act. The operations call these so the tests and the behaviour cannot drift apart.
 */
export const LEVELS = ['floor', 'block', 'chief', 'estate', 'admin'] as const
export type TicketLevel = 0 | 1 | 2 | 3 | 4
export type TicketStatus = 'open' | 'acknowledged' | 'in_progress' | 'resolved' | 'closed' | 'cancelled'
export type Priority = 'low' | 'normal' | 'high' | 'urgent'

export const PRIORITIES: readonly Priority[] = ['low', 'normal', 'high', 'urgent']
export const PRIORITY_FACTOR: Record<Priority, number> = { urgent: 0.5, high: 0.75, normal: 1, low: 1.5 }

/** The words used for each level in notifications and pages (D1384). */
export const LEVEL_LABEL = ['floor warden', 'block warden', 'chief warden', 'estate officer', 'administrator'] as const

export interface CategoryDef {
  code: string
  label: string
  resolveMinutes: number
  escalateAfterMinutes: number
}

export const DEFAULT_CATEGORIES: readonly CategoryDef[] = [
  { code: 'water', label: 'Water supply', resolveMinutes: 240, escalateAfterMinutes: 60 },
  { code: 'electrical', label: 'Electrical', resolveMinutes: 240, escalateAfterMinutes: 60 },
  { code: 'plumbing', label: 'Plumbing and bathroom', resolveMinutes: 480, escalateAfterMinutes: 120 },
  { code: 'cleaning', label: 'Cleaning and housekeeping', resolveMinutes: 1440, escalateAfterMinutes: 360 },
  { code: 'internet', label: 'Internet and Wi-Fi', resolveMinutes: 1440, escalateAfterMinutes: 360 },
  { code: 'pest', label: 'Pest control', resolveMinutes: 1440, escalateAfterMinutes: 360 },
  { code: 'furniture', label: 'Furniture', resolveMinutes: 4320, escalateAfterMinutes: 1440 },
  { code: 'other', label: 'Other', resolveMinutes: 4320, escalateAfterMinutes: 1440 },
]

export const slaMinutes = (resolveMinutes: number, p: Priority): number => Math.ceil(resolveMinutes * PRIORITY_FACTOR[p])
export const levelMinutes = (escalateMinutes: number, p: Priority): number => Math.ceil(escalateMinutes * PRIORITY_FACTOR[p])

export const ACTIVE: readonly TicketStatus[] = ['open', 'acknowledged', 'in_progress']

const MOVES: Record<TicketStatus, readonly TicketStatus[]> = {
  open: ['acknowledged', 'in_progress', 'resolved', 'cancelled'],
  acknowledged: ['in_progress', 'resolved', 'cancelled'],
  in_progress: ['resolved'],
  resolved: ['closed', 'open'],
  closed: [],
  cancelled: [],
}

export const canMove = (from: TicketStatus, to: TicketStatus): boolean => MOVES[from].includes(to)

/** Whether the escalation timer has run out: an active ticket below the top level whose level time has passed. */
export function breached(t: { status: TicketStatus; level: TicketLevel; levelDueAt: Date }, now: Date): boolean {
  return ACTIVE.includes(t.status) && t.level < 4 && t.levelDueAt.getTime() <= now.getTime()
}

/** The level a person acts at: the highest they hold. Unscoped hostel staff count as chief while scoped access is off (D1375). */
export function actingLevel(a: {
  admin: boolean
  estate: boolean
  chief: boolean
  block: boolean
  floor: boolean
  unscopedStaff: boolean
}): TicketLevel | null {
  if (a.admin) return 4
  if (a.estate) return 3
  if (a.chief || a.unscopedStaff) return 2
  if (a.block) return 1
  if (a.floor) return 0
  return null
}

export const canActOn = (acting: TicketLevel | null, ticketLevel: TicketLevel): boolean => acting !== null && acting >= ticketLevel
