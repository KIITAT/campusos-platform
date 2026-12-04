import type { Cell, Projection, Projector, ToolDef } from '@campusos/module-framework/ai-tools'

/**
 * The hostel tools of the on-premises assistant (P2-25a1). `GET /rooms` returns
 * each room's residents (name, e-mail, allocation) beside its counts; these
 * projectors keep a positive list of block, room, floor, capacity and occupied
 * and discard the rest before anything reaches the model (NEW-401). Rooms are read
 * whole, in the asking warden's scope, and filtered by block code here (R12).
 */

const HOSTEL = ['institution_admin', 'super_admin', 'hostel_staff'] as const

export const aiTools: readonly ToolDef[] = [
  {
    id: 'hostel_blocks', module: 'hostel', paths: ['/blocks'], roles: HOSTEL, scope: 'assigned',
    description: 'Hostel blocks in your scope: code and name.',
    params: { blockCode: 'code' }, required: [],
    columns: [
      { key: 'code', label: 'Block', unit: 'text' },
      { key: 'name', label: 'Name', unit: 'text' },
    ],
    operations: ['rows', 'count'], categories: ['hostel'],
    keywords: ['block', 'blocks', 'hostel', 'wing', 'building'],
  },
  {
    id: 'hostel_rooms', module: 'hostel', paths: ['/rooms'], roles: HOSTEL, scope: 'assigned',
    description: 'Hostel rooms in your scope: block, room number, floor, capacity and how many beds are occupied.',
    params: { blockCode: 'code' }, required: [],
    columns: [
      { key: 'blockCode', label: 'Block', unit: 'text' },
      { key: 'number', label: 'Room', unit: 'text' },
      { key: 'floor', label: 'Floor', unit: 'count' },
      { key: 'capacity', label: 'Capacity', unit: 'count' },
      { key: 'occupied', label: 'Occupied', unit: 'count' },
    ],
    operations: ['rows', 'sum', 'count'], categories: ['hostel'],
    keywords: ['room', 'rooms', 'floor', 'capacity', 'occupied', 'hostel', 'vacant'],
  },
  {
    id: 'hostel_beds', module: 'hostel', paths: ['/rooms'], roles: HOSTEL, scope: 'assigned',
    description: 'Beds per hostel block in your scope: capacity, occupied and free.',
    params: { blockCode: 'code' }, required: [],
    columns: [
      { key: 'blockCode', label: 'Block', unit: 'text' },
      { key: 'capacity', label: 'Beds', unit: 'count' },
      { key: 'occupied', label: 'Occupied', unit: 'count' },
      { key: 'free', label: 'Free', unit: 'count' },
    ],
    operations: ['rows', 'sum'], categories: ['hostel'],
    keywords: ['bed', 'beds', 'free', 'vacancy', 'vacancies', 'available', 'hostel', 'occupancy'],
  },
]

const shape = (): never => { throw new Error('unexpected shape from the source route') }
const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : shape())
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(obj) : shape())
const int = (v: unknown): number => (Number.isSafeInteger(v) ? (v as number) : shape())
const str = (v: unknown): string => (typeof v === 'string' ? v : shape())
const norm = (s: unknown) => String(s).normalize('NFC').trim().toLowerCase()

/** The rooms of one block when a code is named, read through the positive list only. */
const roomsOf = (raw: unknown, blockCode: unknown) =>
  arr(raw)
    .filter((r) => blockCode === undefined || norm(r.blockCode) === norm(blockCode))
    .map((r) => ({ block: str(r.blockCode), number: str(r.number), floor: int(r.floor), capacity: int(r.capacity), occupied: int(r.occupied) }))

export const projectors: Record<string, Projector> = {
  hostel_blocks(raw, args): Projection {
    const rows = arr(raw)
      .filter((r) => args.blockCode === undefined || norm(r.code) === norm(args.blockCode))
      .map((r): Cell[] => [str(r.code), str(r.name)])
    return { rows, complete: true, total: rows.length }
  },

  hostel_rooms(raw, args): Projection {
    const rows = roomsOf(raw, args.blockCode).map((r): Cell[] => [r.block, r.number, r.floor, r.capacity, r.occupied])
    return { rows, complete: true, total: rows.length }
  },

  hostel_beds(raw, args): Projection {
    const byBlock = new Map<string, { capacity: number; occupied: number }>()
    for (const r of roomsOf(raw, args.blockCode)) {
      const t = byBlock.get(r.block) ?? { capacity: 0, occupied: 0 }
      byBlock.set(r.block, { capacity: t.capacity + r.capacity, occupied: t.occupied + r.occupied })
    }
    const rows = [...byBlock].map(([block, t]): Cell[] => [block, t.capacity, t.occupied, t.capacity - t.occupied])
    return { rows, complete: true, total: rows.length }
  },
}
