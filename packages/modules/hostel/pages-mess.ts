import { formatPaise } from '@campusos/money'
import { param, type PluginPage } from '@campusos/module-framework'
import {
  WEEKDAYS,
  damagedLines,
  feeChoices,
  freeRoomChoices,
  listConditions,
  listMesses,
  listPlans,
  listRebates,
  listRoomRequests,
  mealCounts,
  mealLabel,
  myHostel,
  myMess,
  ratingSummary,
  weekMenu,
  listRooms,
  type Actor,
} from './api'

const WARDEN = ['institution_admin', 'super_admin', 'hostel_staff'] as const
const ADMIN = ['institution_admin', 'super_admin'] as const

const MEAL_OPTIONS = ['breakfast', 'lunch', 'snacks', 'dinner'].map((m) => ({ value: m, label: mealLabel(m) }))
const DIET_OPTIONS = [
  { value: 'veg', label: 'vegetarian' },
  { value: 'non_veg', label: 'non-vegetarian' },
  { value: 'jain', label: 'Jain' },
]
const DIET_LABEL: Record<string, string> = { veg: 'Veg', non_veg: 'Non-veg', jain: 'Jain' }
const WEEKDAY_OPTIONS = WEEKDAYS.slice(1).map((label, i) => ({ value: String(i + 1), label }))
const CONDITION_OPTIONS = [
  { value: 'good', label: 'good' },
  { value: 'fair', label: 'fair' },
  { value: 'damaged', label: 'damaged' },
]

/** The week as table rows: a line per weekday and a cell per meal, each diet on its own line of text. */
function menuRows(days: Awaited<ReturnType<typeof weekMenu>>['days']) {
  return days.map((d) => ({
    day: WEEKDAYS[d.weekday]!,
    ...Object.fromEntries(
      d.meals.map((m) => [m.meal, m.items.map((i) => `${DIET_LABEL[i.diet]}: ${i.items}`).join(' | ') || '-']),
    ),
  }))
}

const MENU_COLUMNS = [
  { key: 'day', label: 'Day' },
  { key: 'breakfast', label: 'Breakfast' },
  { key: 'lunch', label: 'Lunch' },
  { key: 'snacks', label: 'Snacks' },
  { key: 'dinner', label: 'Dinner' },
]

export const messPages: PluginPage[] = [
  {
    path: '/mess',
    title: 'Mess',
    menu: 'Mess',
    roles: [...WARDEN, 'student'],
    async load(actor, req) {
      const a = actor as Actor
      const student = a.role === 'student'
      const admin = a.role === 'institution_admin' || a.role === 'super_admin'
      const messId = param(req, 'messId')
      const [menu, plans, rebates, messes] = await Promise.all([weekMenu(a, { messId }), listPlans(a), listRebates(a), listMesses(a)])
      if (student) {
        const mine = await myMess(a)
        return {
          student,
          admin,
          mine: mine.subscription,
          menu: menuRows(menu.days),
          messName: menu.messName ?? '',
          planOptions: plans.map((p) => ({ value: p.id, label: `${p.messName}: ${p.name}, ${p.fee} a month` })),
          rebates: rebates.map((r) => ({ ...r, amount: r.amountPaise === null ? '-' : formatPaise(r.amountPaise), posted: r.posted ? 'posted' : '' })),
        }
      }
      const counts = await mealCounts(a, { date: param(req, 'date') })
      const [summary, rooms, fees] = await Promise.all([ratingSummary(a, {}), listRooms(a), feeChoices(a)])
      return {
        student,
        admin,
        messName: menu.messName ?? '',
        messLinks: messes.map((m) => ({ label: m.name, href: `/m/hostel/mess?messId=${m.id}`, active: m.id === menu.messId })),
        messOptions: messes.map((m) => ({ value: m.id, label: m.name })),
        menu: menuRows(menu.days),
        plans: plans.map((p) => ({ ...p, meals: p.meals.map(mealLabel).join(', ') })),
        planOptions: plans.map((p) => ({ value: p.id, label: `${p.messName}: ${p.name}, ${p.fee} a month` })),
        countsDate: counts.date,
        counts: counts.meals.map((m) => ({ meal: mealLabel(m.meal), expected: m.expected, onLeave: m.onLeave, veg: m.byDiet.veg, nonVeg: m.byDiet.non_veg, jain: m.byDiet.jain })),
        ratings: summary.meals.map((m) => ({ meal: mealLabel(m.meal), count: m.count, average: m.count ? m.average.toFixed(2) : '-' })),
        comments: summary.recent.map((r) => ({ ...r, meal: mealLabel(r.meal) })),
        rebates: rebates.map((r) => ({ ...r, amount: r.amountPaise === null ? '-' : formatPaise(r.amountPaise), who: r.name ?? '-', posted: r.posted ? 'posted' : '' })),
        approvedRebates: rebates.filter((r) => r.status === 'approved' && !r.posted).map((r) => ({ value: r.id, label: `${r.name ?? 'Resident'}, ${r.fromOn} to ${r.toOn}, ${formatPaise(r.amountPaise ?? 0)}` })),
        pendingRebates: rebates.filter((r) => r.status === 'requested').map((r) => ({ value: r.id, label: `${r.name ?? 'Resident'}, ${r.fromOn} to ${r.toOn}` })),
        residentOptions: rooms.flatMap((r) => r.residents.map((p) => ({ value: p.studentId, label: `${r.blockCode}-${r.number}: ${p.name ?? p.email}` }))),
        feesOn: fees.on,
        termOptions: fees.terms,
      }
    },
    sections: (data) =>
      data.student
        ? [
            data.mine
              ? {
                  kind: 'figures',
                  title: 'My plan',
                  figures: [
                    { label: 'Plan', value: String((data.mine as { planName: string }).planName) },
                    { label: 'A month', value: String((data.mine as { monthlyFee: string }).monthlyFee) },
                    { label: 'Diet', value: String(DIET_LABEL[(data.mine as { diet: string }).diet] ?? '') },
                  ],
                }
              : { kind: 'note', text: 'You are not on a mess plan. Choose one below; its fee is added to your fee account.' },
            { kind: 'table', title: `This week's menu${data.messName ? `, ${String(data.messName)}` : ''}`, rows: 'menu', empty: 'No menu has been set yet.', columns: MENU_COLUMNS, fixedOrder: true },
            ...(data.mine
              ? [
                  {
                    kind: 'form' as const,
                    title: 'Rate a meal',
                    note: 'One to five, once a meal a day; rating again replaces yours. The kitchen sees comments without your name.',
                    submit: 'Rate',
                    path: '/mess/ratings',
                    fields: [
                      { name: 'meal', label: 'Meal', kind: 'select' as const, options: MEAL_OPTIONS },
                      { name: 'stars', label: 'Stars', kind: 'select' as const, options: [5, 4, 3, 2, 1].map((n) => ({ value: String(n), label: String(n) })) },
                      { name: 'comment', label: 'Comment', optional: true },
                    ],
                  },
                  {
                    kind: 'form' as const,
                    title: 'Ask for a rebate',
                    note: 'For days you are away. A warden decides; an approved rebate is worked out in whole days against what you were charged, and an administrator posts it to your fee account.',
                    submit: 'Ask',
                    path: '/mess/rebates',
                    fields: [
                      { name: 'fromOn', label: 'From', kind: 'date' as const },
                      { name: 'toOn', label: 'To', kind: 'date' as const, hint: 'At most 31 days' },
                      { name: 'reason', label: 'Reason' },
                    ],
                  },
                  { kind: 'form' as const, title: 'Leave the plan', submit: 'Leave', path: '/mess/subscriptions/end', fields: [] },
                ]
              : [
                  {
                    kind: 'form' as const,
                    title: 'Take a plan',
                    submit: 'Take plan',
                    path: '/mess/subscriptions',
                    fields: [
                      { name: 'planId', label: 'Plan', kind: 'select' as const, options: 'planOptions' },
                      { name: 'diet', label: 'Diet', kind: 'select' as const, options: DIET_OPTIONS },
                    ],
                  },
                ]),
            {
              kind: 'table',
              title: 'My rebates',
              rows: 'rebates',
              empty: 'None.',
              columns: [
                { key: 'fromOn', label: 'From', kind: 'date' },
                { key: 'toOn', label: 'To', kind: 'date' },
                { key: 'status', label: 'Status', kind: 'status' },
                { key: 'amount', label: 'Rebate' },
                { key: 'posted', label: 'Posted' },
                { key: 'decisionNote', label: 'Note' },
              ],
            },
          ]
        : [
            { kind: 'links', title: 'Mess', links: data.messLinks as never },
            { kind: 'table', title: `Weekly menu${data.messName ? `, ${String(data.messName)}` : ''}`, rows: 'menu', empty: 'No mess yet: add one below.', columns: MENU_COLUMNS, fixedOrder: true },
            {
              kind: 'form',
              title: 'Set a menu line',
              note: 'One line a weekday, meal and diet; setting it again replaces it, and leaving the dishes empty clears it.',
              submit: 'Save',
              path: '/mess/menu',
              method: 'PUT',
              fields: [
                { name: 'messId', label: 'Mess', kind: 'select', options: 'messOptions' },
                { name: 'weekday', label: 'Day', kind: 'select', options: WEEKDAY_OPTIONS },
                { name: 'meal', label: 'Meal', kind: 'select', options: MEAL_OPTIONS },
                { name: 'diet', label: 'Diet', kind: 'select', options: DIET_OPTIONS },
                { name: 'items', label: 'Dishes', optional: true },
              ],
            },
            {
              kind: 'form',
              title: 'Expected diners on a day',
              submit: 'Show',
              path: '/mess',
              method: 'GET',
              fields: [{ name: 'date', label: 'Day', kind: 'date', value: String(data.countsDate), optional: true }],
            },
            {
              kind: 'table',
              title: `Expected diners, ${String(data.countsDate)}`,
              note: 'Residents on a plan that includes the meal, less those on leave or on an approved rebate. Counted in whole days: a resident on leave for part of a day is left out for all of it, and late passes are not considered, so read it as a lower bound.',
              rows: 'counts',
              empty: 'Nobody is on a plan.',
              fixedOrder: true,
              columns: [
                { key: 'meal', label: 'Meal' },
                { key: 'expected', label: 'Expected' },
                { key: 'onLeave', label: 'On leave' },
                { key: 'veg', label: 'Veg' },
                { key: 'nonVeg', label: 'Non-veg' },
                { key: 'jain', label: 'Jain' },
              ],
            },
            {
              kind: 'table',
              title: 'Ratings, last 30 days',
              rows: 'ratings',
              fixedOrder: true,
              columns: [
                { key: 'meal', label: 'Meal' },
                { key: 'count', label: 'Ratings' },
                { key: 'average', label: 'Average of 5' },
              ],
            },
            {
              kind: 'table',
              title: 'Latest comments',
              note: 'Shown without names.',
              rows: 'comments',
              empty: 'None.',
              columns: [
                { key: 'onDate', label: 'Day', kind: 'date' },
                { key: 'meal', label: 'Meal' },
                { key: 'stars', label: 'Stars' },
                { key: 'comment', label: 'Comment' },
              ],
            },
            {
              kind: 'table',
              title: 'Rebate requests',
              rows: 'rebates',
              empty: 'None.',
              columns: [
                { key: 'who', label: 'Resident' },
                { key: 'fromOn', label: 'From', kind: 'date' },
                { key: 'toOn', label: 'To', kind: 'date' },
                { key: 'reason', label: 'Reason' },
                { key: 'status', label: 'Status', kind: 'status' },
                { key: 'amount', label: 'Rebate' },
                { key: 'posted', label: 'Posted' },
              ],
            },
            {
              kind: 'form',
              title: 'Decide a rebate',
              note: 'An approval works out the rebate in whole days against the charge as it stands and records it. An administrator posts it below.',
              submit: 'Decide',
              path: '/mess/rebates/decide',
              fields: [
                { name: 'rebateId', label: 'Request', kind: 'select', options: 'pendingRebates' },
                { name: 'decision', label: 'Decision', kind: 'select', options: [{ value: 'approved', label: 'approve' }, { value: 'refused', label: 'refuse' }] },
                { name: 'note', label: 'Note (needed to refuse)', optional: true },
              ],
            },
            {
              kind: 'form',
              title: 'Post an approved rebate to Fees',
              note: 'Once the term is invoiced the student gets a credit note; before that the rebate waits, approved. Once only.',
              submit: 'Post',
              path: '/mess/rebates/post',
              roles: [...ADMIN],
              fields: [{ name: 'rebateId', label: 'Approved rebate', kind: 'select', options: 'approvedRebates' }],
            },
            { kind: 'table', title: 'Plans', rows: 'plans', empty: 'No plans yet.', columns: [{ key: 'messName', label: 'Mess' }, { key: 'name', label: 'Plan' }, { key: 'fee', label: 'A month' }, { key: 'meals', label: 'Meals' }] },
            {
              kind: 'form',
              title: 'Subscribe a resident',
              submit: 'Subscribe',
              path: '/mess/subscriptions',
              fields: [
                { name: 'studentId', label: 'Resident', kind: 'select', options: 'residentOptions' },
                { name: 'planId', label: 'Plan', kind: 'select', options: 'planOptions' },
                { name: 'diet', label: 'Diet', kind: 'select', options: DIET_OPTIONS },
                { name: 'from', label: 'From', kind: 'date', optional: true, hint: 'Today when empty' },
              ],
            },
            {
              kind: 'form',
              title: 'End a resident\'s plan',
              submit: 'End plan',
              path: '/mess/subscriptions/end',
              fields: [
                { name: 'studentId', label: 'Resident', kind: 'select', options: 'residentOptions' },
                { name: 'on', label: 'Last day is the day before', kind: 'date', optional: true, hint: 'Today when empty' },
              ],
            },
            {
              kind: 'form',
              title: 'Add a mess',
              submit: 'Add',
              path: '/mess/messes',
              fields: [{ name: 'name', label: 'Name', hint: 'e.g. Main mess' }],
            },
            {
              kind: 'form',
              title: 'Add a plan',
              note: 'The monthly fee is charged through Fees to each subscribed resident, per term, prorated for the days on the plan.',
              submit: 'Add plan',
              path: '/mess/plans',
              roles: [...ADMIN],
              fields: [
                { name: 'messId', label: 'Mess', kind: 'select', options: 'messOptions' },
                { name: 'name', label: 'Plan name', hint: 'e.g. Full board' },
                { name: 'monthlyFee', label: 'Monthly fee (rupees)' },
              ],
            },
            ...(data.feesOn
              ? [
                  {
                    kind: 'form' as const,
                    title: 'Bill a term',
                    note: 'Charges every plan covering the term that has no charge yet. Safe to repeat.',
                    submit: 'Bill',
                    path: '/mess/charges',
                    roles: [...ADMIN],
                    fields: [{ name: 'termId', label: 'Term', kind: 'select' as const, options: 'termOptions' }],
                  },
                ]
              : []),
          ],
  },

  {
    path: '/requests',
    title: 'Room requests',
    menu: 'Room requests',
    roles: [...WARDEN, 'student'],
    async load(actor, req) {
      const a = actor as Actor
      const student = a.role === 'student'
      const admin = a.role === 'institution_admin' || a.role === 'super_admin'
      const [requests, free] = await Promise.all([listRoomRequests(a), freeRoomChoices(a)])
      const rows = requests.map((r) => ({ ...r, who: r.name ?? '-', peer: r.peerName ? `${r.peerName} (${r.peerStatus})` : '-', wants: r.wantsRoom ?? '-', reasonShown: r.reason ?? 'private' }))
      if (student) {
        const mine = await myHostel(a)
        const checks = mine.allocationId ? await listConditions(a, { allocationId: mine.allocationId }) : []
        return {
          student,
          admin,
          allocated: mine.allocated,
          requests: rows.filter((r) => !r.asPeer),
          asked: rows.filter((r) => r.asPeer),
          openOptions: rows.filter((r) => !r.asPeer && r.status === 'requested').map((r) => ({ value: r.id, label: `${r.kind} from ${r.fromRoom}` })),
          askedOptions: rows.filter((r) => r.asPeer && r.status === 'requested' && r.peerStatus === 'pending').map((r) => ({ value: r.id, label: `${r.who} (${r.fromRoom}) asks to swap with you` })),
          freeOptions: [{ value: '', label: 'no preference' }, ...free],
          checks: checks.map((c) => ({ ...c, wasAtCheckIn: c.checkInCondition ?? '-' })),
        }
      }
      const rooms = await listRooms(a)
      const allocationId = param(req, 'allocationId')
      const checks = allocationId ? await listConditions(a, { allocationId }) : []
      return {
        student,
        admin,
        requests: rows,
        pendingOptions: rows.filter((r) => r.status === 'requested').map((r) => ({ value: r.id, label: `${r.who}: ${r.kind} from ${r.fromRoom}${r.peerStatus ? `, other resident ${r.peerStatus}` : ''}` })),
        freeOptions: [{ value: '', label: 'the room asked for' }, ...free],
        stays: rooms.flatMap((r) => r.residents.map((p) => ({ value: p.allocationId, label: `${r.blockCode}-${r.number}: ${p.name ?? p.email}` }))),
        allocationId: allocationId ?? '',
        checks: checks.map((c) => ({ ...c, wasAtCheckIn: c.checkInCondition ?? '-', damage: c.damagePaise ? formatPaise(c.damagePaise) : '-' })),
        damaged: admin ? await damagedLines(a) : [],
        charged: admin ? await damagedLines(a, true) : [],
      }
    },
    sections: (data) =>
      data.student
        ? [
            data.allocated
              ? { kind: 'note', text: 'Ask to move to another room, or to swap with another resident, who must accept. A warden decides; nothing moves until they do.' }
              : { kind: 'note', text: 'You have no bed to move from. The hostel office allocates beds.' },
            ...(data.allocated
              ? [
                  {
                    kind: 'form' as const,
                    title: 'Ask for a change or a swap',
                    note: 'One request at a time. For a swap, give the other resident\'s e-mail address; they are asked first.',
                    submit: 'Ask',
                    path: '/room-requests',
                    fields: [
                      { name: 'kind', label: 'What', kind: 'select' as const, options: [{ value: 'change', label: 'move to another room' }, { value: 'swap', label: 'swap with a resident' }] },
                      { name: 'preferredRoomId', label: 'Room you would like', kind: 'select' as const, options: 'freeOptions', optional: true },
                      { name: 'peerEmail', label: 'Swap with (e-mail)', optional: true },
                      { name: 'reason', label: 'Reason' },
                    ],
                  },
                ]
              : []),
            {
              kind: 'table',
              title: 'My requests',
              rows: 'requests',
              empty: 'None.',
              columns: [
                { key: 'kind', label: 'What' },
                { key: 'fromRoom', label: 'From' },
                { key: 'wants', label: 'Asked for' },
                { key: 'peer', label: 'Swap with' },
                { key: 'status', label: 'Status', kind: 'status' },
                { key: 'decisionReason', label: 'Warden\'s reason' },
              ],
            },
            { kind: 'form', title: 'Withdraw a request', submit: 'Withdraw', path: '/room-requests/cancel', fields: [{ name: 'requestId', label: 'Request', kind: 'select', options: 'openOptions' }] },
            {
              kind: 'table',
              title: 'Swaps asked of me',
              rows: 'asked',
              empty: 'None.',
              columns: [
                { key: 'who', label: 'Resident' },
                { key: 'fromRoom', label: 'Their room' },
                { key: 'peerStatus', label: 'Your answer', kind: 'status' },
                { key: 'status', label: 'Status', kind: 'status' },
              ],
            },
            {
              kind: 'form',
              title: 'Answer a swap',
              submit: 'Answer',
              path: '/room-requests/peer',
              fields: [
                { name: 'requestId', label: 'Request', kind: 'select', options: 'askedOptions' },
                { name: 'accept', label: 'Answer', kind: 'select', options: [{ value: 'true', label: 'accept' }, { value: 'false', label: 'decline' }] },
              ],
            },
            {
              kind: 'table',
              title: 'My room\'s condition',
              note: 'What the warden recorded at check-in and check-out.',
              rows: 'checks',
              empty: 'Nothing recorded yet.',
              columns: [
                { key: 'phase', label: 'When' },
                { key: 'item', label: 'Item' },
                { key: 'condition', label: 'Condition', kind: 'status' },
                { key: 'wasAtCheckIn', label: 'At check-in' },
                { key: 'note', label: 'Note' },
              ],
            },
          ]
        : [
            {
              kind: 'table',
              title: 'Requests',
              rows: 'requests',
              empty: 'None.',
              columns: [
                { key: 'who', label: 'Resident' },
                { key: 'kind', label: 'What' },
                { key: 'fromRoom', label: 'From' },
                { key: 'wants', label: 'Asked for' },
                { key: 'peer', label: 'Swap with' },
                { key: 'reasonShown', label: 'Reason' },
                { key: 'status', label: 'Status', kind: 'status' },
              ],
            },
            {
              kind: 'form',
              title: 'Decide a request',
              note: 'Approving moves the resident, and for a swap both residents, in one step; Fees follows the move. A swap needs the other resident to accept first. Refusing needs a reason.',
              submit: 'Decide',
              path: '/room-requests/decide',
              fields: [
                { name: 'requestId', label: 'Request', kind: 'select', options: 'pendingOptions' },
                { name: 'decision', label: 'Decision', kind: 'select', options: [{ value: 'approved', label: 'approve' }, { value: 'refused', label: 'refuse' }] },
                { name: 'roomId', label: 'Move to (a change)', kind: 'select', options: 'freeOptions', optional: true },
                { name: 'reason', label: 'Reason (needed to refuse)', optional: true },
                { name: 'on', label: 'Effective', kind: 'date', optional: true, hint: 'Today when empty' },
              ],
            },
            {
              kind: 'form',
              title: 'Room condition of a stay',
              submit: 'Show',
              path: '/requests',
              method: 'GET',
              fields: [{ name: 'allocationId', label: 'Resident', kind: 'select', options: 'stays', value: String(data.allocationId) }],
            },
            {
              kind: 'table',
              title: 'Checklist',
              rows: 'checks',
              empty: 'Choose a resident above, or nothing is recorded yet.',
              columns: [
                { key: 'phase', label: 'When' },
                { key: 'item', label: 'Item' },
                { key: 'condition', label: 'Condition', kind: 'status' },
                { key: 'wasAtCheckIn', label: 'At check-in' },
                { key: 'note', label: 'Note' },
                { key: 'damage', label: 'Charged' },
              ],
            },
            {
              kind: 'form',
              title: 'Record an item',
              note: 'Take the checklist at check-in and again at check-out. An item found damaged at check-out can then be charged by an administrator.',
              submit: 'Record',
              path: '/conditions',
              fields: [
                { name: 'allocationId', label: 'Resident', kind: 'select', options: 'stays' },
                { name: 'phase', label: 'When', kind: 'select', options: [{ value: 'check_in', label: 'check-in' }, { value: 'check_out', label: 'check-out' }] },
                { name: 'item', label: 'Item', hint: 'e.g. Mattress, Window, Fan' },
                { name: 'condition', label: 'Condition', kind: 'select', options: CONDITION_OPTIONS },
                { name: 'note', label: 'Note', optional: true },
              ],
            },
            {
              kind: 'form',
              title: 'Charge a damaged item',
              note: 'Posts a charge to the resident\'s fee account, once, with the reason on the audit trail.',
              submit: 'Charge',
              path: '/conditions/damage',
              roles: [...ADMIN],
              fields: [
                { name: 'checkId', label: 'Item', kind: 'select', options: 'damaged' },
                { name: 'amount', label: 'Amount (rupees)' },
                { name: 'reason', label: 'Reason' },
                { name: 'confirm', label: 'Confirm a charge above Rs 5,000', kind: 'checkbox', optional: true },
              ],
            },
            {
              kind: 'form',
              title: 'Cancel a damage charge',
              note: 'Withdraws a charge not yet invoiced, so the item can be charged again. The reason goes on the audit trail.',
              submit: 'Cancel charge',
              path: '/conditions/damage/cancel',
              roles: [...ADMIN],
              fields: [
                { name: 'checkId', label: 'Item', kind: 'select', options: 'charged' },
                { name: 'reason', label: 'Reason' },
              ],
            },
          ],
  },
]
