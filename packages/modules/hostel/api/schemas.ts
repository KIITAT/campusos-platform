import * as z from 'zod'
import { blockKindEnum, checkInStatusEnum } from '../schema'

const uuid = z.uuid()
const day = z.iso.date()

export const createBlockSchema = z
  .object({
    code: z.string().trim().min(1).max(20),
    name: z.string().trim().min(1).max(120),
    kind: z.enum(blockKindEnum.enumValues).default('any'),
    wardenUserId: z.string().min(1).nullish(),
  })
  .meta({ id: 'HostelBlockCreate' })

export const addRoomsSchema = z
  .object({
    blockId: uuid,
    /** One per room. A floor's worth is typed at once, as it is built. */
    numbers: z.array(z.string().trim().min(1).max(20)).min(1).max(500),
    floor: z.coerce.number().int().min(-2).max(60).default(0),
    capacity: z.coerce.number().int().min(1).max(20).default(2),
  })
  .meta({ id: 'HostelRoomsAdd' })

export const allocateSchema = z
  .object({
    roomId: uuid,
    studentId: z.string().min(1),
    allocatedOn: day.nullish(),
  })
  .meta({ id: 'HostelAllocate' })

/** The fee per bed per term, as typed in rupees; empty clears it (decision 576). */
export const setRoomFeeSchema = z
  .object({
    blockId: uuid,
    /** Only the rooms with this many beds: single, double and triple are priced apart. */
    capacity: z.coerce.number().int().min(1).max(20).nullish(),
    // Omitted is empty: a web form drops a blank field, and a blank fee is the clear.
    termFee: z.string().trim().max(20).default(''),
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'HostelRoomFeeSet' })

export const chargeTermSchema = z.object({ termId: uuid }).meta({ id: 'HostelChargeTerm' })

export const vacateSchema = z
  .object({
    allocationId: uuid,
    vacatedOn: day.nullish(),
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'HostelVacate' })

export const grantLeaveSchema = z
  .object({
    studentId: z.string().min(1),
    fromOn: day,
    toOn: day,
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'HostelLeaveGrant' })

export const markSchema = z
  .object({
    blockId: uuid,
    studentId: z.string().min(1),
    onNight: day.nullish(),
    status: z.enum(checkInStatusEnum.enumValues).default('present'),
    note: z.string().trim().max(500).nullish(),
  })
  .meta({ id: 'HostelCheckInMark' })

export const scanSchema = z
  .object({
    /** `blockId.window.token`, as printed on the gate screen. */
    code: z.string().min(3).max(200),
    blockId: uuid,
    onNight: day.nullish(),
  })
  .meta({ id: 'HostelCheckInScan' })

export const visitorInSchema = z
  .object({
    blockId: uuid,
    studentId: z.string().min(1).nullish(),
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().max(20).nullish(),
    relation: z.string().trim().max(60).nullish(),
    purpose: z.string().trim().max(200).nullish(),
  })
  .meta({ id: 'HostelVisitorIn' })

export const visitorOutSchema = z
  .object({ visitorId: uuid })
  .meta({ id: 'HostelVisitorOut' })

// --- reads -----------------------------------------------------------------

export const roomRowSchema = z
  .object({
    id: uuid,
    blockId: uuid,
    blockCode: z.string(),
    number: z.string(),
    floor: z.number().int(),
    capacity: z.number().int(),
    /** One bed for a term, charged through fees; null when not charged. */
    termFeePaise: z.number().int().nullable(),
    occupied: z.number().int(),
    residents: z.array(
      z.object({
        allocationId: uuid,
        studentId: z.string(),
        name: z.string().nullable(),
        email: z.string().nullable(),
        allocatedOn: z.string(),
      }),
    ),
  })
  .meta({ id: 'HostelRoom' })

export const rollCallRowSchema = z
  .object({
    studentId: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    roomNumber: z.string(),
    status: z.enum(checkInStatusEnum.enumValues).nullable(),
    method: z.string().nullable(),
    note: z.string().nullable(),
    /** Leave granted in advance, so an empty bed is expected not missing. */
    onLeave: z.boolean(),
  })
  .meta({ id: 'HostelRollCallRow' })

export const rollCallSchema = z
  .object({
    blockId: uuid,
    blockCode: z.string(),
    onNight: z.string(),
    /** 'scan' when Attendance is enabled for this institution, else 'manual'. */
    mode: z.enum(['scan', 'manual']),
    rows: z.array(rollCallRowSchema),
    present: z.number().int(),
    absent: z.number().int(),
    onLeave: z.number().int(),
    unmarked: z.number().int(),
  })
  .meta({ id: 'HostelRollCall' })

export const visitorRowSchema = z
  .object({
    id: uuid,
    name: z.string(),
    phone: z.string().nullable(),
    relation: z.string().nullable(),
    purpose: z.string().nullable(),
    studentName: z.string().nullable(),
    enteredAt: z.string(),
    exitedAt: z.string().nullable(),
  })
  .meta({ id: 'HostelVisitor' })

export const myHostelSchema = z
  .object({
    allocated: z.boolean(),
    /** The open allocation, which the condition checklist hangs from (P2-22d). */
    allocationId: z.string().nullable(),
    blockCode: z.string().nullable(),
    blockName: z.string().nullable(),
    roomNumber: z.string().nullable(),
    floor: z.number().int().nullable(),
    roommates: z.array(z.object({ studentId: z.string(), name: z.string().nullable() })),
    allocatedOn: z.string().nullable(),
    recentNights: z.array(
      z.object({
        onNight: z.string(),
        status: z.enum(checkInStatusEnum.enumValues),
        method: z.string(),
      }),
    ),
    upcomingLeave: z.array(
      z.object({ fromOn: z.string(), toOn: z.string(), reason: z.string() }),
    ),
    /** Where the hostel believes the resident is, and whether library and class status are shared (P2-22a). */
    presence: z.object({ sharing: z.boolean(), status: z.string(), label: z.string() }).nullable(),
    policyNotice: z.string(),
    /** The resident's latest room request, so My hostel can say where it stands (P2-22d). */
    roomRequest: z
      .object({ id: z.string(), kind: z.string(), status: z.string(), peerStatus: z.string().nullable(), decisionReason: z.string().nullable() })
      .nullable(),
  })
  .meta({ id: 'HostelMyStatus' })

export type RoomRow = z.infer<typeof roomRowSchema>
export type RollCall = z.infer<typeof rollCallSchema>
export type VisitorRow = z.infer<typeof visitorRowSchema>
export type MyHostel = z.infer<typeof myHostelSchema>

// --- the warden portal (P2-22b) -----------------------------------------------

const evidenceEnum = z.enum(['checked_in', 'leave', 'late_pass', 'library', 'library_exit', 'class'])
const presenceEnum = z.enum(['in_hostel', 'in_library', 'in_class', 'out_of_campus', 'unknown'])

export const nightQuerySchema = z
  .object({ blockId: uuid, floor: z.coerce.number().int().min(-2).max(60).optional() })
  .meta({ id: 'HostelNightQuery' })

export const nightRowSchema = z
  .object({
    studentId: z.string(),
    name: z.string().nullable(),
    room: z.string(),
    floor: z.number().int(),
    status: presenceEnum,
    label: z.string(),
    /** What accounts for the resident tonight; null for an exception. */
    evidence: evidenceEnum.nullable(),
    /** Minutes since the block's curfew, for an exception after curfew. */
    minutesPastCurfew: z.number().int().nullable(),
    caseId: z.string().nullable(),
  })
  .meta({ id: 'HostelNightRow' })

export const nightViewSchema = z
  .object({
    night: z.string(),
    block: z.object({ id: uuid, code: z.string(), name: z.string() }),
    floor: z.number().int().nullable(),
    curfewAt: z.string(),
    summary: z.object({
      residents: z.number().int(),
      accounted: z.number().int(),
      exceptions: z.number().int(),
      inLibrary: z.number().int(),
      onLeave: z.number().int(),
      inHostel: z.number().int(),
    }),
    prefilled: z.array(nightRowSchema),
    exceptions: z.array(nightRowSchema),
  })
  .meta({ id: 'HostelNightView' })

export type NightRow = z.infer<typeof nightRowSchema>
export type NightView = z.infer<typeof nightViewSchema>

const totalsSchema = z.object({
  residents: z.number().int(),
  inHostel: z.number().int(),
  inLibrary: z.number().int(),
  inClass: z.number().int(),
  outOfCampus: z.number().int(),
  unknown: z.number().int(),
})

export const dashboardQuerySchema = z
  .object({
    blockId: uuid.optional(),
    floor: z.coerce.number().int().min(-2).max(60).optional(),
    status: presenceEnum.optional(),
  })
  .meta({ id: 'HostelDashboardQuery' })

export const dashboardSchema = z
  .object({
    generatedAt: z.string(),
    totals: totalsSchema,
    blocks: z.array(
      z.object({
        id: uuid,
        code: z.string(),
        name: z.string(),
        totals: totalsSchema,
        floors: z.array(z.object({ floor: z.number().int(), totals: totalsSchema })),
      }),
    ),
    /** Residents whose presence consent is given, over residents. */
    coverage: z.object({ given: z.number().int(), total: z.number().int() }),
    openCases: z.number().int(),
    alerts: z.array(
      z.object({
        kind: z.enum(['open_case', 'library_after_close', 'absent_three_nights']),
        studentId: z.string(),
        name: z.string().nullable(),
        room: z.string(),
        since: z.string(),
      }),
    ),
    /** Only when `status` is asked for: at most 200, by name. */
    residents: z
      .array(z.object({ studentId: z.string(), name: z.string().nullable(), room: z.string(), status: presenceEnum, label: z.string() }))
      .optional(),
  })
  .meta({ id: 'HostelDashboard' })

export type DashboardTotals = z.infer<typeof totalsSchema>
export type Dashboard = z.infer<typeof dashboardSchema>

export const residentQuerySchema = z.object({ studentId: z.string().min(1) }).meta({ id: 'HostelResidentQuery' })

export const recordDisciplineSchema = z
  .object({
    studentId: z.string().min(1),
    points: z.coerce.number().int().min(1).max(20),
    action: z.enum(['warning', 'written_warning', 'fine', 'suspension', 'other']),
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'HostelDisciplineRecord' })

export const withdrawDisciplineSchema = z
  .object({ id: uuid, reason: z.string().trim().min(5).max(300) })
  .meta({ id: 'HostelDisciplineWithdraw' })

export const disciplineRowSchema = z
  .object({
    id: uuid,
    points: z.number().int(),
    action: z.string(),
    reason: z.string(),
    createdAt: z.string(),
    withdrawnAt: z.string().nullable(),
    withdrawReason: z.string().nullable(),
  })
  .meta({ id: 'HostelDisciplineRow' })

export const residentViewSchema = z
  .object({
    studentId: z.string(),
    name: z.string().nullable(),
    block: z.string().nullable(),
    room: z.string().nullable(),
    floor: z.number().int().nullable(),
    presence: z.object({ status: presenceEnum, label: z.string(), sharing: z.boolean() }),
    /** Curfew cases of the last 90 days. */
    lateComing: z.object({
      count: z.number().int(),
      cases: z.array(z.object({ night: z.string(), minutesToResolution: z.number().int().nullable(), resolution: z.string().nullable() })),
    }),
    discipline: z.object({ activePoints: z.number().int(), records: z.array(disciplineRowSchema) }),
    onLeaveNow: z.boolean(),
    leave: z.array(z.object({ fromOn: z.string(), toOn: z.string(), reason: z.string() })),
    /** Open maintenance tickets of the resident (P2-22c, D1388). */
    openIssues: z.array(z.object({ id: uuid, ref: z.string(), category: z.string(), status: z.string(), dueAt: z.string() })),
    emergencyContact: z.string().nullable(),
    canRecordDiscipline: z.boolean(),
  })
  .meta({ id: 'HostelResidentView' })

export type ResidentView = z.infer<typeof residentViewSchema>
export type DisciplineRow = z.infer<typeof disciplineRowSchema>

export const roomQuerySchema = z.object({ roomId: uuid }).meta({ id: 'HostelRoomQuery' })

export const roomViewSchema = z
  .object({
    id: uuid,
    block: z.object({ id: uuid, code: z.string(), name: z.string() }),
    number: z.string(),
    floor: z.number().int(),
    capacity: z.number().int(),
    occupied: z.number().int(),
    occupants: z.array(z.object({ studentId: z.string(), name: z.string().nullable(), allocatedOn: z.string() })),
    /** Open maintenance tickets of the room (P2-22c, D1388). */
    tickets: z.array(z.object({ id: uuid, ref: z.string(), category: z.string(), status: z.string(), priority: z.string(), dueAt: z.string(), overdue: z.boolean() })),
    /** The condition checklist of the room: null until P2-22d. */
    inventory: z.null(),
  })
  .meta({ id: 'HostelRoomView' })

export type RoomView = z.infer<typeof roomViewSchema>

// --- maintenance tickets (P2-22c) -------------------------------------------

const reasonText = (min: number, max: number) => z.string().trim().min(min).max(max)

export const raiseTicketSchema = z
  .object({
    category: z.string().trim().min(2).max(30),
    priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
    title: reasonText(3, 120),
    description: reasonText(5, 2000),
    roomId: uuid.nullish(),
    blockId: uuid.nullish(),
    floor: z.coerce.number().int().min(-2).max(60).nullish(),
    forStudentId: z.string().min(1).nullish(),
  })
  .refine((d) => (d.roomId ? !d.blockId && d.floor == null : !!d.blockId && d.floor != null), {
    message: 'give a room, or a block and a floor for a common area',
  })
  .meta({ id: 'HostelTicketRaise' })

export const ticketPhotoSchema = z.object({ ticketId: uuid, file: z.unknown() }).meta({ id: 'HostelTicketPhoto' })

export const ticketCategoriesSchema = z
  .object({
    categories: z
      .array(
        z.object({
          code: z.string().regex(/^[a-z][a-z_]{1,29}$/),
          label: z.string().trim().min(2).max(60),
          resolveMinutes: z.coerce.number().int().min(30).max(43200),
          escalateAfterMinutes: z.coerce.number().int().min(15).max(43200),
          // A page form posts yes or no; only an explicit no switches a kind off.
          active: z.preprocess((v) => !(v === false || v === 'false' || v === 'no' || v === '0'), z.boolean()),
        }),
      )
      .min(1)
      .max(40),
  })
  .meta({ id: 'HostelTicketCategories' })

export const ticketIdSchema = z.object({ ticketId: uuid }).meta({ id: 'HostelTicketId' })

export const ticketStatusSchema = z
  .object({ ticketId: uuid, status: z.enum(['in_progress', 'resolved']), note: z.string().trim().max(500).nullish() })
  .meta({ id: 'HostelTicketStatus' })

export const ticketAssignSchema = z.object({ ticketId: uuid, userId: z.string().min(1) }).meta({ id: 'HostelTicketAssign' })

export const ticketCancelSchema = z.object({ ticketId: uuid, reason: reasonText(5, 300).nullish() }).meta({ id: 'HostelTicketCancel' })

export const ticketConfirmSchema = z
  .object({ ticketId: uuid, rating: z.coerce.number().int().min(1).max(5), comment: z.string().trim().max(500).nullish() })
  .meta({ id: 'HostelTicketConfirm' })

export const ticketReopenSchema = z.object({ ticketId: uuid, reason: reasonText(5, 500) }).meta({ id: 'HostelTicketReopen' })

export const ticketEscalateSchema = z
  .object({ ticketId: uuid, reason: reasonText(5, 500), toLevel: z.coerce.number().int().min(1).max(4).nullish() })
  .meta({ id: 'HostelTicketEscalate' })

export const ticketFiltersSchema = z.object({
  status: z.enum(['open', 'acknowledged', 'in_progress', 'resolved', 'closed', 'cancelled']).nullish(),
  level: z.coerce.number().int().min(0).max(4).nullish(),
  category: z.string().max(30).nullish(),
  blockId: uuid.nullish(),
  floor: z.coerce.number().int().min(-2).max(60).nullish(),
  overdue: z.boolean().nullish(),
  mine: z.boolean().nullish(),
})
export type TicketFilters = z.infer<typeof ticketFiltersSchema>

export const ticketQuerySchema = z.object({ id: uuid }).meta({ id: 'HostelTicketQuery' })
