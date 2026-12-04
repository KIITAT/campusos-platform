import * as z from 'zod'
import { manifest } from '../manifest'
import {
  addRoomsSchema,
  allocateSchema,
  chargeTermSchema,
  createBlockSchema,
  dashboardSchema,
  disciplineRowSchema,
  grantLeaveSchema,
  markSchema,
  myHostelSchema,
  nightViewSchema,
  recordDisciplineSchema,
  residentViewSchema,
  rollCallSchema,
  roomRowSchema,
  roomViewSchema,
  scanSchema,
  setRoomFeeSchema,
  vacateSchema,
  withdrawDisciplineSchema,
  visitorInSchema,
  visitorOutSchema,
  visitorRowSchema,
} from './schemas'
import { setPolicySchema, setBlockCurfewSchema } from './policy'
import { addScopeSchema, removeScopeSchema } from './wardens'
import { resolveCaseSchema } from './curfew'
import {
  createMessSchema, createPlanSchema, decideRebateSchema, postRebateSchema, endSubscriptionSchema, rateSchema, requestRebateSchema,
  setMenuSlotSchema, subscribeSchema,
} from './mess'
import {
  cancelDamageSchema, cancelRoomRequestSchema, chargeDamageSchema, decideRoomRequestSchema, recordConditionSchema, requestRoomSchema,
  respondToSwapSchema,
} from './room-requests'
import {
  raiseTicketSchema,
  ticketCancelSchema,
  ticketCategoriesSchema,
  ticketConfirmSchema,
  ticketEscalateSchema,
  ticketIdSchema,
  ticketPhotoSchema,
  ticketReopenSchema,
  ticketStatusSchema,
  ticketAssignSchema,
} from './schemas'
import { cancelWindowSchema, createWindowSchema, decidePassSchema, requestPassSchema } from './late-stay'

const base = manifest.apiBasePath
const err = z.object({ error: z.string(), message: z.string() })
const json = (schema: z.ZodType) => ({ 'application/json': { schema } })
const gated = {
  '403': { description: 'Forbidden, or the module is not enabled', content: json(err) },
}

/** Presence, the curfew ladder, late stay and warden scopes (P2-22a). */
const presencePaths = {
  [`${base}/presence/cases`]: {
    get: {
      summary: 'Curfew cases, open by default (?resolved=1 for resolved ones), newest first, a page at a time',
      tags: ['hostel'],
      responses: { '200': { description: 'OK' }, ...gated },
    },
  },
  [`${base}/presence/cases/resolve`]: {
    post: {
      summary: 'Resolve a case by hand: verified in person, or closed with a note. Audited.',
      tags: ['hostel'],
      requestBody: { content: json(resolveCaseSchema) },
      responses: {
        '200': { description: 'Resolved' },
        ...gated,
        '404': { description: 'No such case', content: json(err) },
        '409': { description: 'Already resolved (case_closed)', content: json(err) },
      },
    },
  },
  [`${base}/presence/student`]: {
    get: {
      summary: 'One resident\'s presence, recent cases and log, and emergency contact. Reading it is logged as a sensitive read.',
      tags: ['hostel'],
      responses: { '200': { description: 'OK' }, ...gated, '404': { description: 'No such student', content: json(err) } },
    },
  },
  [`${base}/policy`]: {
    get: { summary: 'The curfew and ladder policy, or the defaults', tags: ['hostel'], responses: { '200': { description: 'OK' }, ...gated } },
    put: {
      summary: 'Set the curfew and ladder policy (administrators). Reason mandatory and audited.',
      tags: ['hostel'],
      requestBody: { content: json(setPolicySchema) },
      responses: { '200': { description: 'Set' }, ...gated },
    },
  },
  [`${base}/blocks/curfew`]: {
    post: {
      summary: 'Set one block\'s own curfew, or null to follow the institution\'s (administrators)',
      tags: ['hostel'],
      requestBody: { content: json(setBlockCurfewSchema) },
      responses: { '200': { description: 'Set' }, ...gated, '404': { description: 'No such block', content: json(err) } },
    },
  },
  [`${base}/scopes`]: {
    get: { summary: 'Warden scopes (administrators)', tags: ['hostel'], responses: { '200': { description: 'OK' }, ...gated } },
    post: {
      summary: 'Give a hostel staff member a floor, block, chief or estate scope (administrators)',
      tags: ['hostel'],
      requestBody: { content: json(addScopeSchema) },
      responses: { '200': { description: 'Added' }, ...gated, '400': { description: 'Not hostel staff', content: json(err) } },
    },
  },
  [`${base}/scopes/remove`]: {
    post: {
      summary: 'Remove a warden scope (administrators)',
      tags: ['hostel'],
      requestBody: { content: json(removeScopeSchema) },
      responses: { '200': { description: 'Removed' }, ...gated, '404': { description: 'No such scope', content: json(err) } },
    },
  },
  [`${base}/late-stay/windows`]: {
    get: { summary: 'Late-stay windows', tags: ['hostel'], responses: { '200': { description: 'OK' }, ...gated } },
    post: {
      summary: 'Move curfew for a block or all blocks on given nights (administrators or a chief warden)',
      tags: ['hostel'],
      requestBody: { content: json(createWindowSchema) },
      responses: { '200': { description: 'Created' }, ...gated },
    },
  },
  [`${base}/late-stay/windows/cancel`]: {
    post: {
      summary: 'Cancel a late-stay window',
      tags: ['hostel'],
      requestBody: { content: json(cancelWindowSchema) },
      responses: { '200': { description: 'Cancelled' }, ...gated, '404': { description: 'No such window', content: json(err) } },
    },
  },
  [`${base}/late-stay/passes`]: {
    get: { summary: 'Late-stay passes (a resident sees their own)', tags: ['hostel'], responses: { '200': { description: 'OK' }, ...gated } },
    post: {
      summary: 'A resident asks for tonight\'s late-stay pass',
      tags: ['hostel'],
      requestBody: { content: json(requestPassSchema) },
      responses: {
        '200': { description: 'Requested' },
        ...gated,
        '409': { description: 'A pass is already open, or the time is past the latest allowed', content: json(err) },
      },
    },
  },
  [`${base}/late-stay/passes/decide`]: {
    post: {
      summary: 'Approve or refuse a late-stay pass; the resident is told',
      tags: ['hostel'],
      requestBody: { content: json(decidePassSchema) },
      responses: { '200': { description: 'Decided' }, ...gated, '404': { description: 'No such pass', content: json(err) } },
    },
  },
}

const get = (summary: string) => ({ get: { summary, tags: ['hostel'], responses: { '200': { description: 'OK' }, ...gated } } })
const post = (summary: string, schema: z.ZodType, extra: Record<string, unknown> = {}) => ({
  post: { summary, tags: ['hostel'], requestBody: { content: json(schema) }, responses: { '200': { description: 'Done' }, ...gated, ...extra } },
})

/** The mess, room requests, the condition checklist and the damage charge (P2-22d, P2-22e). */
const messPaths = {
  [`${base}/mess/messes`]: { ...get('The messes (kitchens)'), ...post('Add a mess, for one block or the whole campus', createMessSchema) },
  [`${base}/mess/menu`]: {
    ...get('The weekly menu of a mess (?messId=), by weekday and meal, each line tagged veg, non_veg or jain; a resident gets their own mess'),
    put: { summary: 'Set one slot of the weekly menu; empty items clear it', tags: ['hostel'], requestBody: { content: json(setMenuSlotSchema) }, responses: { '200': { description: 'Saved' }, ...gated } },
  },
  [`${base}/mess/plans`]: { ...get('Meal plans with their monthly fee'), ...post('Create a meal plan (administrators)', createPlanSchema, { '409': { description: 'A plan with that name exists', content: json(err) } }) },
  [`${base}/mess/subscriptions`]: {
    ...post('Take a plan: a resident for themself, a warden for a named resident. The fee is charged through Fees in the same transaction', subscribeSchema, {
      '409': { description: 'Already subscribed (already_subscribed)', content: json(err) },
    }),
  },
  [`${base}/mess/subscriptions/end`]: { ...post('End a plan; a charge not yet invoiced shrinks to the days used', endSubscriptionSchema) },
  [`${base}/mess/charges`]: {
    ...post('Charge every mess subscription covering a term that has no charge for it yet (administrators); safe to repeat', z.object({ termId: z.uuid() })),
  },
  [`${base}/mess/counts`]: { ...get('Expected diners at each meal on a day (?date=): subscribed residents less those on leave or on an approved rebate') },
  [`${base}/mess/me`]: { ...get("The resident's own plan") },
  [`${base}/mess/ratings`]: { ...get('Averages by meal and the latest comments, without names (?days=)'), ...post('A resident rates a meal, one to five, once a day; a second rating replaces the first', rateSchema) },
  [`${base}/mess/rebates`]: { ...get('Rebate requests: the queue for wardens, their own for a resident'), ...post('A resident asks for a rebate for days away', requestRebateSchema) },
  [`${base}/mess/rebates/decide`]: {
    ...post('Approve or refuse a rebate. An approval records what the days are worth against the charge as it stands; an administrator posts it', decideRebateSchema, {
      '409': { description: 'Already decided (already_decided)', content: json(err) },
    }),
  },
  [`${base}/mess/rebates/post`]: {
    ...post('Post an approved rebate to Fees (administrators): credited through the credit note, only once the term is invoiced; once only', postRebateSchema, {
      '409': { description: 'Already posted (already_posted), not approved (not_approved) or the term is not invoiced yet (term_not_invoiced)', content: json(err) },
    }),
  },
  [`${base}/room-requests`]: { ...get('Room requests: the open queue for wardens; for a resident, their own and swaps asked of them'), ...post('A resident asks to change rooms or to swap with a named resident', requestRoomSchema, { '409': { description: 'A request is already open (request_open)', content: json(err) } }) },
  [`${base}/room-requests/peer`]: { ...post('The named resident accepts or declines a swap', respondToSwapSchema) },
  [`${base}/room-requests/cancel`]: { ...post('A resident withdraws an open request', cancelRoomRequestSchema) },
  [`${base}/room-requests/decide`]: {
    ...post('Approve or refuse. Approval vacates and allocates in one transaction, fees following; refusal needs a reason', decideRoomRequestSchema, {
      '409': { description: 'Decided already, the other resident has not accepted, or the room is full', content: json(err) },
    }),
  },
  [`${base}/conditions`]: { ...get('The room condition checklist of one stay (?allocationId=); a resident sees only their own'), ...post('Record one item of the room condition at check-in or check-out', recordConditionSchema) },
  [`${base}/conditions/damage`]: {
    ...post('Charge a damaged item found at check-out to the fee account (administrators); once per line, reason audited', chargeDamageSchema, {
      '409': { description: 'Already charged (already_charged), or above the limit without confirm (confirm_needed)', content: json(err) },
    }),
  },
  [`${base}/conditions/damage/cancel`]: {
    ...post('Cancel a damage charge not yet invoiced, with a reason (administrators); the line can be charged again', cancelDamageSchema, {
      '409': { description: 'No charge (not_charged) or already on an invoice (charge_invoiced)', content: json(err) },
    }),
  },
}

const scoped = {
  '403': { description: 'Forbidden; out_of_scope when the resident, room or block is outside your floor or block; no_scope when you have no block assigned', content: json(err) },
}

/** The warden portal: night view, headcount, resident and room views, discipline (P2-22b). */
/** Maintenance tickets (P2-22c). */
const ticketPaths = {
  [`${base}/tickets`]: {
    get: { summary: 'Tickets the caller may see, newest first, a page at a time (filters: status, level, category, blockId, floor, overdue, mine)', tags: ['hostel'], responses: { '200': { description: 'OK' }, ...gated } },
    post: {
      summary: 'Raise a ticket for a room or a common area (a student for their own, a warden in scope, an administrator anywhere)',
      tags: ['hostel'],
      requestBody: { content: json(raiseTicketSchema) },
      responses: { '200': { description: 'Raised' }, ...gated, '409': { description: 'Ten open tickets already (too_many_open)', content: json(err) } },
    },
  },
  [`${base}/tickets/view`]: {
    get: { summary: 'One ticket with its history, photos, service time and what the caller may do', tags: ['hostel'], responses: { '200': { description: 'OK' }, ...gated, '404': { description: 'No such ticket', content: json(err) } } },
  },
  [`${base}/tickets/photos`]: {
    post: {
      summary: "Add a PNG or JPEG photo (at most 3, 5 MiB each); location data is stripped",
      tags: ['hostel'],
      requestBody: { content: json(ticketPhotoSchema) },
      responses: { '200': { description: 'Done' }, ...gated, '404': { description: 'No such ticket', content: json(err) }, '409': { description: 'Three photos already (too_many_photos)', content: json(err) } },
    },
  },
  [`${base}/tickets/photo`]: {
    get: { summary: 'A photo, served as its checked type', tags: ['hostel'], responses: { '200': { description: 'The image' }, ...gated, '404': { description: 'No such photo', content: json(err) } } },
  },
  [`${base}/tickets/acknowledge`]: {
    post: {
      summary: "Take a ticket (the first warden to do so keeps it)",
      tags: ['hostel'],
      requestBody: { content: json(ticketIdSchema) },
      responses: { '200': { description: 'Done' }, ...gated, '404': { description: 'No such ticket', content: json(err) }, '409': { description: 'Already taken', content: json(err) } },
    },
  },
  [`${base}/tickets/status`]: {
    post: {
      summary: "Mark a ticket in progress, or resolved with a note",
      tags: ['hostel'],
      requestBody: { content: json(ticketStatusSchema) },
      responses: { '200': { description: 'Done' }, ...gated, '404': { description: 'No such ticket', content: json(err) } },
    },
  },
  [`${base}/tickets/assign`]: {
    post: {
      summary: "Give a ticket to a member of hostel staff who covers it. Audited.",
      tags: ['hostel'],
      requestBody: { content: json(ticketAssignSchema) },
      responses: { '200': { description: 'Done' }, ...gated, '404': { description: 'No such ticket', content: json(err) } },
    },
  },
  [`${base}/tickets/escalate`]: {
    post: {
      summary: "Pass a ticket up the chain, with a reason. Audited.",
      tags: ['hostel'],
      requestBody: { content: json(ticketEscalateSchema) },
      responses: { '200': { description: 'Done' }, ...gated, '404': { description: 'No such ticket', content: json(err) }, '409': { description: 'Too early for the reporter (too_early)', content: json(err) } },
    },
  },
  [`${base}/tickets/cancel`]: {
    post: {
      summary: "Cancel a ticket: the reporter in the first hour while open, or a warden with a reason. Audited.",
      tags: ['hostel'],
      requestBody: { content: json(ticketCancelSchema) },
      responses: { '200': { description: 'Done' }, ...gated, '404': { description: 'No such ticket', content: json(err) } },
    },
  },
  [`${base}/tickets/confirm`]: {
    post: {
      summary: "Confirm a resolved ticket is fixed, with a rating. Audited.",
      tags: ['hostel'],
      requestBody: { content: json(ticketConfirmSchema) },
      responses: { '200': { description: 'Done' }, ...gated, '404': { description: 'No such ticket', content: json(err) } },
    },
  },
  [`${base}/tickets/reopen`]: {
    post: {
      summary: "Reopen a resolved ticket within 7 days. Audited.",
      tags: ['hostel'],
      requestBody: { content: json(ticketReopenSchema) },
      responses: { '200': { description: 'Done' }, ...gated, '404': { description: 'No such ticket', content: json(err) }, '409': { description: 'Past 7 days (reopen_window_closed)', content: json(err) } },
    },
  },
  [`${base}/tickets/categories`]: {
    get: { summary: 'The ticket categories and their service times', tags: ['hostel'], responses: { '200': { description: 'OK' }, ...gated } },
    put: {
      summary: 'Set service times and add or switch off categories (administrators). Audited.',
      tags: ['hostel'],
      requestBody: { content: json(ticketCategoriesSchema) },
      responses: { '200': { description: 'Set' }, ...gated },
    },
  },
}

const portalPaths = {
  [`${base}/night`]: {
    get: {
      summary: "Tonight's roll call for a block (and optionally a floor): residents the evidence accounts for, and the exceptions to verify. At most 1,000 residents.",
      tags: ['hostel'],
      responses: { '200': { description: 'OK', content: json(nightViewSchema) }, ...scoped, '400': { description: 'Too many residents: choose a floor (too_many)', content: json(err) } },
    },
  },
  [`${base}/dashboard`]: {
    get: {
      summary: 'Headcount per block and floor with consent coverage and alerts; ?status= lists the residents with that status (at most 200)',
      tags: ['hostel'],
      responses: { '200': { description: 'OK', content: json(dashboardSchema) }, ...scoped },
    },
  },
  [`${base}/residents/view`]: {
    get: {
      summary: "One resident for a warden: presence, late-coming, discipline, leave, emergency contact. Logged as a sensitive read.",
      tags: ['hostel'],
      responses: { '200': { description: 'OK', content: json(residentViewSchema) }, ...scoped, '404': { description: 'No such resident', content: json(err) } },
    },
  },
  [`${base}/rooms/view`]: {
    get: {
      summary: 'One room: who sleeps there and how full it is',
      tags: ['hostel'],
      responses: { '200': { description: 'OK', content: json(roomViewSchema) }, ...scoped, '404': { description: 'No such room', content: json(err) } },
    },
  },
  [`${base}/discipline`]: {
    post: {
      summary: 'Record a disciplinary point (administrators, the chief warden, or the block warden). A fine raises no charge. Audited.',
      tags: ['hostel'],
      requestBody: { content: json(recordDisciplineSchema) },
      responses: { '200': { description: 'Recorded', content: json(disciplineRowSchema.partial()) }, ...scoped, '404': { description: 'No such resident', content: json(err) } },
    },
  },
  [`${base}/discipline/withdraw`]: {
    post: {
      summary: 'Withdraw a disciplinary record (administrators and the chief warden). Audited.',
      tags: ['hostel'],
      requestBody: { content: json(withdrawDisciplineSchema) },
      responses: {
        '200': { description: 'Withdrawn' },
        ...scoped,
        '404': { description: 'No such record', content: json(err) },
        '409': { description: 'Already withdrawn (already_withdrawn)', content: json(err) },
      },
    },
  },
}

export const paths = {
  ...presencePaths,
  ...messPaths,
  ...portalPaths,
  ...ticketPaths,
  [`${base}/blocks`]: {
    get: {
      summary: 'Hostel blocks',
      tags: ['hostel'],
      responses: { '200': { description: 'OK' }, ...gated },
    },
    post: {
      summary: 'Create a block',
      description:
        "A block carries a kind (mens/womens/any). Allocating a student to the wrong block is " +
        'the mistake with the worst consequences here, so it is modelled rather than left to a ' +
        'naming convention.',
      tags: ['hostel'],
      requestBody: { content: json(createBlockSchema) },
      responses: {
        '200': { description: 'Created' },
        ...gated,
        '409': { description: 'That block code is in use', content: json(err) },
      },
    },
  },

  [`${base}/rooms`]: {
    get: {
      summary: 'Rooms with their current residents and free beds',
      tags: ['hostel'],
      responses: {
        '200': { description: 'OK', content: json(z.array(roomRowSchema)) },
        ...gated,
      },
    },
    post: {
      summary: 'Add rooms to a block, a floor at a time',
      tags: ['hostel'],
      requestBody: { content: json(addRoomsSchema) },
      responses: {
        '200': { description: 'Added' },
        ...gated,
        '409': { description: 'A room number already exists', content: json(err) },
      },
    },
  },

  [`${base}/rooms/fee`]: {
    post: {
      summary: 'Set the fee per bed per term on a block\'s rooms (administrators). Reason mandatory and audited.',
      tags: ['hostel'],
      requestBody: { content: json(setRoomFeeSchema) },
      responses: { '200': { description: 'Set' }, ...gated, '404': { description: 'No such block', content: json(err) } },
    },
  },
  [`${base}/charges`]: {
    post: {
      summary: 'Charge every resident of a term who has no charge for it yet, through Fees (administrators)',
      description: 'Prorated by the nights inside the term. Safe to repeat: a resident is charged once per term.',
      tags: ['hostel'],
      requestBody: { content: json(chargeTermSchema) },
      responses: {
        '200': { description: 'Charged' },
        ...gated,
        '409': { description: 'The Fees module is not enabled', content: json(err) },
      },
    },
  },

  [`${base}/allocations`]: {
    post: {
      summary: 'Allocate a bed',
      description:
        'A room cannot exceed its capacity and a student cannot hold two beds. Both are ' +
        'enforced in Postgres -- the occupancy recount runs under a row lock, so two wardens ' +
        'reaching for the last bed cannot both win.',
      tags: ['hostel'],
      requestBody: { content: json(allocateSchema) },
      responses: {
        '200': { description: 'Allocated' },
        ...gated,
        '409': { description: 'Room full, or the student already has a bed', content: json(err) },
      },
    },
  },
  [`${base}/allocations/vacate`]: {
    post: {
      summary: 'Vacate a bed. Reason mandatory and audited.',
      description:
        'History is kept rather than overwritten: "who was in 204 last March" is a question ' +
        'hostels are asked, usually by somebody official.',
      tags: ['hostel'],
      requestBody: { content: json(vacateSchema) },
      responses: { '200': { description: 'Vacated' }, ...gated },
    },
  },

  [`${base}/leave`]: {
    post: {
      summary: 'Record approved leave, so an empty bed is expected rather than missing',
      description:
        'Overlapping leave for one student is refused by a GiST exclusion constraint: two rows ' +
        'could otherwise disagree about why the bed is empty.',
      tags: ['hostel'],
      requestBody: { content: json(grantLeaveSchema) },
      responses: { '200': { description: 'Granted' }, ...gated },
    },
  },

  [`${base}/rollcall`]: {
    get: {
      summary: "One block's roll call for a night, with every resident listed",
      description:
        '`mode` is "scan" when the Attendance module is enabled for this institution and ' +
        '"manual" when it is not. The soft dependency is visible in the response rather than ' +
        'hidden: a client renders a QR screen or a tick list from this field.',
      tags: ['hostel'],
      responses: {
        '200': { description: 'OK', content: json(rollCallSchema) },
        ...gated,
      },
    },
  },
  [`${base}/rollcall/qr`]: {
    get: {
      summary: 'The rotating code for a gate screen',
      description:
        'Requires the Attendance module: the token primitive is borrowed from it. Without it ' +
        'this returns 409 rather than a code nobody can scan.',
      tags: ['hostel'],
      responses: {
        '200': { description: 'OK' },
        ...gated,
        '409': { description: 'Attendance is not enabled', content: json(err) },
      },
    },
  },
  [`${base}/rollcall/scan`]: {
    post: {
      summary: 'A resident scanning in at the gate',
      tags: ['hostel'],
      requestBody: { content: json(scanSchema) },
      responses: {
        '200': { description: 'Recorded' },
        ...gated,
        '409': { description: 'Stale or invalid code, or already recorded', content: json(err) },
      },
    },
  },
  [`${base}/rollcall/mark`]: {
    post: {
      summary: 'The manual register: a warden ticking names off a list',
      description:
        'Always available, whether or not Attendance is enabled. A manual mark may correct a ' +
        'scan; a scan may never overwrite a warden.',
      tags: ['hostel'],
      requestBody: { content: json(markSchema) },
      responses: { '200': { description: 'Recorded' }, ...gated },
    },
  },

  [`${base}/visitors`]: {
    get: {
      summary: 'The gate register, newest first, a page at a time',
      tags: ['hostel'],
      responses: {
        '200': {
          description: 'OK',
          content: json(z.object({ rows: z.array(visitorRowSchema), total: z.number().int(), next: z.string().nullable() })),
        },
        ...gated,
      },
    },
    post: {
      summary: 'Sign a visitor in',
      tags: ['hostel'],
      requestBody: { content: json(visitorInSchema) },
      responses: { '200': { description: 'Signed in' }, ...gated },
    },
  },
  [`${base}/visitors/out`]: {
    post: {
      summary: 'Sign a visitor out',
      tags: ['hostel'],
      requestBody: { content: json(visitorOutSchema) },
      responses: {
        '200': { description: 'Signed out' },
        ...gated,
        '409': { description: 'Already signed out', content: json(err) },
      },
    },
  },

  [`${base}/me`]: {
    get: {
      summary: 'Where a student lives, who with, and their recent nights',
      tags: ['hostel'],
      responses: {
        '200': { description: 'OK', content: json(myHostelSchema) },
        ...gated,
      },
    },
  },
}
