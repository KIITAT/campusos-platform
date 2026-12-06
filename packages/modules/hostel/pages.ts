import { formatPaise } from '@campusos/money'
import { param, type PluginPage } from '@campusos/module-framework'
import {
  categories,
  listTickets,
  myPlace,
  ticketPage,
  ticketView,
  casePage,
  dashboard,
  feeChoices,
  getPolicy,
  listBlocks,
  listCases,
  listPasses,
  listRooms,
  listScopes,
  listWindows,
  myHostel,
  nightView,
  residentView,
  rollCall,
  roomView,
  visitorLog,
  visitorPage,
  type Actor,
} from './api'
import { chartDataKey } from '@campusos/module-framework/chart-datasets'
import { readLandingChart } from './landing-chart'
import { messPages } from './pages-mess'

const WARDEN = ['institution_admin', 'super_admin', 'hostel_staff'] as const
const ADMIN = ['institution_admin', 'super_admin'] as const

/** A page whose data call is refused (403: no block assigned, out of scope) shows the reason as a note; the host would turn a throw into a 500. */
const refusedAsNote = (page: PluginPage): PluginPage => ({
  ...page,
  async load(actor, req) {
    try {
      return await page.load(actor, req)
    } catch (e) {
      if ((e as { status?: unknown })?.status === 403 && e instanceof Error) return { __refused: e.message }
      throw e
    }
  },
  sections: (data) => (typeof data.__refused === 'string' ? [{ kind: 'note', tone: 'warn', text: data.__refused }] : page.sections(data)),
})

const hostelPages: PluginPage[] = [
  {
    path: '/',
    title: 'Hostel',
    menu: 'Rooms',
    roles: [...WARDEN],
    async load(actor, req) {
      const a = actor as Actor
      const blockId = param(req, 'blockId')
      const [blocks, rooms, fees] = await Promise.all([listBlocks(a), listRooms(a, blockId), feeChoices(a)])
      return {
        feesOn: fees.on,
        termOptions: fees.terms,
        rooms: rooms.map((r) => ({
          ...r,
          room: `${r.blockCode}-${r.number}`,
          free: r.capacity - r.occupied,
          fee: r.termFeePaise === null ? '-' : formatPaise(r.termFeePaise),
          full: r.occupied >= r.capacity,
          residents: r.residents.map((p) => p.name ?? p.email).join(', ') || 'empty',
        })),
        beds: rooms.reduce((n, r) => n + r.capacity, 0),
        taken: rooms.reduce((n, r) => n + r.occupied, 0),
        blocks: [
          { label: 'all', href: '/m/hostel', active: !blockId },
          ...blocks.map((b) => ({
            label: b.code,
            href: `/m/hostel?blockId=${b.id}`,
            active: b.id === blockId,
          })),
        ],
        blockOptions: blocks.map((b) => ({ value: b.id, label: `${b.code} - ${b.name}` })),
        freeOptions: rooms
          .filter((r) => r.occupied < r.capacity)
          .map((r) => ({
            value: r.id,
            label: `${r.blockCode}-${r.number} — ${r.capacity - r.occupied} free`,
          })),
        residentOptions: rooms.flatMap((r) =>
          r.residents.map((p) => ({
            value: p.allocationId,
            label: `${r.blockCode}-${r.number} — ${p.name ?? p.email}`,
          })),
        ),
      }
    },
    landingChartIds: ['beds-by-block'],
    async loadChartBlocks(actor, _req, ids) {
      if (ids && !ids.includes('beds-by-block')) return {}
      return { [chartDataKey('beds-by-block')]: await readLandingChart(actor as Actor) }
    },
    sections: (data) => [
      { kind: 'links', title: 'Block', links: data.blocks as never },
      {
        kind: 'note',
        text:
          `${data.taken} of ${data.beds} beds taken. A room cannot be over-filled ` +
          `and a student cannot hold two beds — Postgres enforces both, so two ` +
          `wardens allocating at once cannot both win.`,
      },
      ...(Array.isArray(data.p227_beds_by_block)
        ? [{
            kind: 'chart' as const, id: 'beds-by-block', title: 'Beds by block', type: 'bar' as const, rows: 'p227_beds_by_block', x: 'block',
            unit: 'number' as const, series: [{ key: 'occupied', label: 'Occupied' }, { key: 'free', label: 'Free' }], empty: 'No data for these filters.',
          }]
        : []),
      {
        kind: 'table',
        rows: 'rooms',
        empty: 'No rooms yet.',
        columns: [
          { key: 'room', label: 'Room', kind: 'code' },
          { key: 'floor', label: 'Floor' },
          { key: 'occupied', label: 'Taken', alertWhen: 'full' },
          { key: 'capacity', label: 'Beds' },
          { key: 'fee', label: 'Fee a term' },
          { key: 'residents', label: 'Residents' },
        ],
      },
      {
        kind: 'form',
        title: 'Allocate a bed',
        submit: 'Allocate',
        path: '/allocations',
        fields: [
          { name: 'roomId', label: 'Room', kind: 'select', options: 'freeOptions' },
          { name: 'studentId', label: 'Student' },
        ],
      },
      {
        kind: 'form',
        title: 'Vacate a bed',
        note:
          'Audited with a reason. The allocation is kept, not deleted: who slept ' +
          'where is a record somebody official will ask for.',
        submit: 'Vacate',
        path: '/allocations/vacate',
        fields: [
          { name: 'allocationId', label: 'Resident', kind: 'select', options: 'residentOptions' },
          { name: 'reason', label: 'Reason' },
        ],
      },
      {
        kind: 'form',
        title: 'Add a block',
        submit: 'Add block',
        path: '/blocks',
        fields: [
          { name: 'code', label: 'Code', hint: 'e.g. a, ganga' },
          { name: 'name', label: 'Name' },
          {
            name: 'kind',
            label: 'Kind',
            kind: 'select',
            options: [
              { value: 'mens', label: "men's" },
              { value: 'womens', label: "women's" },
              { value: 'any', label: 'any' },
            ],
          },
        ],
      },
      {
        kind: 'form',
        title: 'Add rooms',
        note: 'One number per line or comma separated — a floor at a time.',
        submit: 'Add rooms',
        path: '/rooms',
        fields: [
          { name: 'blockId', label: 'Block', kind: 'select', options: 'blockOptions' },
          { name: 'numbers', label: 'Room numbers', kind: 'textarea', rows: 4 },
          { name: 'floor', label: 'Floor', kind: 'number', value: '1' },
          { name: 'capacity', label: 'Beds per room', kind: 'number', value: '2' },
        ],
      },
      ...(data.feesOn
        ? [
            {
              kind: 'form' as const,
              title: 'Set the room fee',
              note:
                'The fee for one bed for one term, charged to the student\'s fee account: on ' +
                'allocation for the rest of that term, and by "Charge residents" for the terms after. ' +
                'Leave the beds empty to set every room of the block. Leave the fee empty to stop charging.',
              submit: 'Set fee',
              path: '/rooms/fee',
              roles: [...ADMIN],
              fields: [
                { name: 'blockId', label: 'Block', kind: 'select' as const, options: 'blockOptions' },
                { name: 'capacity', label: 'Only rooms with this many beds', kind: 'number' as const, optional: true },
                { name: 'termFee', label: 'Fee a term', kind: 'money' as const, optional: true, hint: 'Rupees.' },
                { name: 'reason', label: 'Reason' },
              ],
            },
            {
              kind: 'form' as const,
              title: 'Charge residents for a term',
              note:
                'Charges everyone living in a priced room during the term who has no charge for it yet, ' +
                'for the nights inside the term. Billed on the next invoice. Safe to run again.',
              submit: 'Charge',
              path: '/charges',
              roles: [...ADMIN],
              fields: [{ name: 'termId', label: 'Term', kind: 'select' as const, options: 'termOptions' }],
            },
          ]
        : []),
    ],
  },

  {
    path: '/rollcall',
    title: 'Roll call',
    menu: 'Roll call',
    roles: [...WARDEN],
    async load(actor, req) {
      const a = actor as Actor
      const blocks = await listBlocks(a)
      const wanted = param(req, 'blockId')
      const block = blocks.find((b) => b.id === wanted) ?? blocks[0]
      if (!block) return { rows: [], blocks: [], mode: 'manual', residents: [] }

      const roll = await rollCall(a, block.id, param(req, 'night'))
      return {
        blockId: block.id,
        mode: roll.mode,
        onNight: roll.onNight,
        present: roll.present,
        absent: roll.absent,
        onLeave: roll.onLeave,
        unmarked: roll.unmarked,
        rows: roll.rows.map((r) => ({
          ...r,
          who: r.name ?? r.email,
          state: r.status ?? (r.onLeave ? 'on leave' : 'not marked'),
          missing: r.status === 'absent' || (!r.status && !r.onLeave),
        })),
        residents: roll.rows.map((r) => ({
          value: r.studentId,
          label: `${r.roomNumber} — ${r.name ?? r.email}`,
        })),
        blocks: blocks.map((b) => ({
          label: b.code,
          href: `/m/hostel/rollcall?blockId=${b.id}`,
          active: b.id === block.id,
        })),
      }
    },
    sections: (data) => [
      { kind: 'links', title: 'Block', links: data.blocks as never },
      {
        kind: 'note',
        text:
          data.mode === 'scan'
            ? 'The Attendance module is enabled, so residents can scan in at the gate — the code rotates every 20 seconds and the previous one still works, so a queue is not punished for being slow. The register below still overrides a scan.'
            : 'The Attendance module is not enabled for this institution, so this is a manual register. Everything on this page works either way; only the gate screen is missing.',
      },
      {
        kind: 'figures',
        figures: [
          { label: 'Present', value: String(data.present ?? 0), tone: 'clear' },
          {
            label: 'Absent',
            value: String(data.absent ?? 0),
            tone: Number(data.absent ?? 0) > 0 ? 'due' : undefined,
          },
          { label: 'On leave', value: String(data.onLeave ?? 0) },
          {
            label: 'Not yet marked',
            value: String(data.unmarked ?? 0),
            tone: Number(data.unmarked ?? 0) > 0 ? 'due' : 'clear',
          },
        ],
      },
      {
        kind: 'table',
        rows: 'rows',
        empty: 'Nobody is resident in this block tonight.',
        columns: [
          { key: 'roomNumber', label: 'Room', kind: 'code' },
          { key: 'who', label: 'Resident' },
          { key: 'state', label: 'Status', kind: 'status', alertWhen: 'missing' },
          { key: 'method', label: 'How' },
          { key: 'note', label: 'Note' },
        ],
      },
      {
        kind: 'form',
        title: 'Mark a resident',
        note: 'A manual mark corrects a scan. A scan never overwrites one of these.',
        submit: 'Record',
        path: '/rollcall/mark',
        fields: [
          { name: 'blockId', kind: 'hidden', label: '', value: String(data.blockId ?? '') },
          { name: 'studentId', label: 'Resident', kind: 'select', options: 'residents' },
          {
            name: 'status',
            label: 'Status',
            kind: 'select',
            options: [
              { value: 'present', label: 'present' },
              { value: 'absent', label: 'absent' },
              { value: 'on_leave', label: 'on leave' },
            ],
          },
          { name: 'note', label: 'Note', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Record leave',
        note:
          'Granted in advance, so an empty bed reads as expected rather than ' +
          'missing. Overlapping leave for one student is refused.',
        submit: 'Grant leave',
        path: '/leave',
        fields: [
          { name: 'studentId', label: 'Resident', kind: 'select', options: 'residents' },
          { name: 'fromOn', label: 'From', kind: 'date' },
          { name: 'toOn', label: 'To', kind: 'date', hint: 'Inclusive' },
          { name: 'reason', label: 'Reason' },
        ],
      },
    ],
  },

  {
    path: '/visitors',
    title: 'Visitors',
    menu: 'Visitors',
    roles: [...WARDEN],
    async load(actor, req) {
      const a = actor as Actor
      const blockId = param(req, 'blockId')
      const [blocks, inside, all] = await Promise.all([
        listBlocks(a),
        // Everyone inside: bounded by the building, not by the years of the log.
        visitorLog(a, blockId, true, visitorPage(new Request('https://x/?n=500'), '')).then((p) => p.rows),
        visitorLog(a, blockId, false, visitorPage(req, 'all')),
      ])
      const row = (v: (typeof all.rows)[number]) => ({
        ...v,
        in: v.enteredAt.slice(11, 16),
        out: v.exitedAt ? v.exitedAt.slice(11, 16) : 'still inside',
        here: !v.exitedAt,
      })
      return {
        inside: inside.map(row),
        all: all.rows.map(row),
        allPage: { total: all.total, next: all.next },
        count: inside.length,
        blockOptions: blocks.map((b) => ({ value: b.id, label: `${b.code} - ${b.name}` })),
        insideOptions: inside.map((v) => ({
          value: v.id,
          label: `${v.name} - in at ${v.enteredAt.slice(11, 16)}`,
        })),
      }
    },
    sections: (data) => [
      {
        kind: 'note',
        text:
          `${data.count} still inside. A log, not an approval queue — what the gate ` +
          `needs at 21:40 is a record of who came and whether they have left.`,
      },
      {
        kind: 'table',
        title: 'Inside now',
        rows: 'inside',
        empty: 'Nobody signed in.',
        columns: [
          { key: 'name', label: 'Visitor' },
          { key: 'relation', label: 'Relation' },
          { key: 'studentName', label: 'For' },
          { key: 'in', label: 'In' },
          { key: 'out', label: 'Out', alertWhen: 'here' },
        ],
      },
      {
        kind: 'form',
        title: 'Sign in',
        submit: 'Sign in',
        path: '/visitors',
        fields: [
          { name: 'blockId', label: 'Block', kind: 'select', options: 'blockOptions' },
          { name: 'name', label: 'Visitor name' },
          { name: 'phone', label: 'Phone', optional: true },
          { name: 'relation', label: 'Relation', optional: true },
          { name: 'studentId', label: 'Visiting (student)', optional: true },
          { name: 'purpose', label: 'Purpose', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Sign out',
        submit: 'Sign out',
        path: '/visitors/out',
        fields: [
          { name: 'visitorId', label: 'Visitor', kind: 'select', options: 'insideOptions' },
        ],
      },
      {
        kind: 'table',
        title: 'Recent',
        rows: 'all',
        paging: { data: 'allPage', sorts: ['entered'] },
        empty: 'Nothing recorded.',
        columns: [
          { key: 'name', label: 'Visitor' },
          { key: 'studentName', label: 'For' },
          { key: 'in', label: 'In' },
          { key: 'out', label: 'Out' },
        ],
      },
    ],
  },

  {
    path: '/presence',
    title: 'Curfew cases',
    menu: 'Curfew cases',
    roles: [...WARDEN],
    async load(actor, req) {
      const a = actor as Actor
      const [open, closed] = await Promise.all([
        listCases(a, { resolved: false }, casePage(req, 'open')),
        listCases(a, { resolved: true }, casePage(req, 'done')),
      ])
      const row = (c: (typeof open.rows)[number]) => ({
        ...c,
        curfewAt: c.curfewAt.toISOString(),
        openedAt: c.openedAt.toISOString(),
        steps: [c.nudgeAt ? 'nudged' : '', c.wardenAt ? 'warden told' : '', c.guardianAt ? 'guardians told' : ''].filter(Boolean).join(', ') || '-',
        resolvedAt: c.resolvedAt ? c.resolvedAt.toISOString() : null,
        how: c.resolution ? c.resolution.replace(/_/g, ' ') : '',
        open: !c.resolvedAt,
      })
      return {
        open: open.rows.map(row),
        openPage: { total: open.total, next: open.next },
        done: closed.rows.map(row),
        donePage: { total: closed.total, next: closed.next },
        count: open.total,
        caseOptions: open.rows.map((c) => ({ value: c.id, label: `${c.name} (${c.blockCode}), night ${c.night}` })),
      }
    },
    sections: (data) => [
      {
        kind: 'note',
        text:
          'A case opens when a resident has not checked in after curfew and nothing accounts for them (a check-in, leave, a late-stay pass, or, with consent, the library or a class). ' +
          'The resident is nudged first, then the floor warden, then guardians (with consent) and the block and chief wardens.',
      },
      { kind: 'figures', figures: [{ label: 'Open cases', value: String(data.count), tone: Number(data.count) > 0 ? 'due' : 'clear' }] },
      {
        kind: 'table',
        title: 'Open',
        rows: 'open',
        paging: { data: 'openPage', sorts: ['opened'] },
        empty: 'No open cases.',
        columns: [
          { key: 'name', label: 'Resident' },
          { key: 'blockCode', label: 'Block', kind: 'code' },
          { key: 'night', label: 'Night', kind: 'date' },
          { key: 'curfewAt', label: 'Curfew', kind: 'when' },
          { key: 'steps', label: 'So far', alertWhen: 'open' },
        ],
      },
      {
        kind: 'form',
        title: 'Resolve a case',
        note: 'Verified in person, or closed with a note. Audited.',
        submit: 'Resolve',
        path: '/presence/cases/resolve',
        fields: [
          { name: 'caseId', label: 'Case', kind: 'select', options: 'caseOptions' },
          {
            name: 'resolution',
            label: 'Outcome',
            kind: 'select',
            options: [
              { value: 'warden_verified', label: 'verified in person' },
              { value: 'warden_closed', label: 'closed with a note' },
            ],
          },
          { name: 'note', label: 'Note', optional: true, hint: 'Required when closing; 5 to 300 characters' },
        ],
      },
      {
        kind: 'table',
        title: 'Resolved',
        rows: 'done',
        paging: { data: 'donePage', sorts: ['opened'] },
        empty: 'Nothing resolved yet.',
        columns: [
          { key: 'name', label: 'Resident' },
          { key: 'night', label: 'Night', kind: 'date' },
          { key: 'how', label: 'Resolved by' },
          { key: 'note', label: 'Note' },
        ],
      },
    ],
  },

  {
    path: '/late-stay',
    title: 'Late stay',
    menu: 'Late stay',
    roles: [...WARDEN, 'student'],
    async load(actor) {
      const a = actor as Actor
      const student = a.role === 'student'
      const [passes, windows, blocks] = await Promise.all([
        listPasses(a),
        student ? Promise.resolve([]) : listWindows(a),
        student ? Promise.resolve([]) : listBlocks(a),
      ])
      const rows = passes as { id: string; name: string; night: string; untilAt: Date | string; reason: string; status: string }[]
      return {
        student,
        passes: rows.map((p) => ({ ...p, untilAt: new Date(p.untilAt).toISOString() })),
        windows: windows as Record<string, unknown>[],
        blockOptions: [{ value: '', label: 'all blocks' }, ...blocks.map((b) => ({ value: b.id, label: `${b.code} - ${b.name}` }))],
        windowOptions: (windows as { id: string; fromOn: string; toOn: string; untilTime: string; cancelledAt: unknown }[])
          .filter((w) => !w.cancelledAt)
          .map((w) => ({ value: w.id, label: `${w.fromOn} to ${w.toOn}, until ${w.untilTime.slice(0, 5)}` })),
        pendingOptions: rows
          .filter((p) => p.status === 'requested')
          .map((p) => ({ value: p.id, label: `${p.name}, night ${p.night}, until ${new Date(p.untilAt).toISOString().slice(11, 16)} UTC` })),
      }
    },
    sections: (data) =>
      data.student
        ? [
            {
              kind: 'note',
              text: 'Ask for a late-stay pass for tonight. A warden approves it; nothing is automatic. Your curfew alerts start from the end of an approved pass.',
            },
            {
              kind: 'form',
              title: 'Ask for a pass',
              submit: 'Ask',
              path: '/late-stay/passes',
              fields: [
                { name: 'untilTime', label: 'Back by (HH:MM)', hint: 'e.g. 23:30' },
                { name: 'nextDay', label: 'That time is after midnight', kind: 'checkbox', optional: true },
                { name: 'reason', label: 'Reason' },
              ],
            },
            {
              kind: 'table',
              title: 'My passes',
              rows: 'passes',
              empty: 'None.',
              columns: [
                { key: 'night', label: 'Night', kind: 'date' },
                { key: 'untilAt', label: 'Until', kind: 'when' },
                { key: 'status', label: 'Status', kind: 'status' },
                { key: 'reason', label: 'Reason' },
              ],
            },
          ]
        : [
            {
              kind: 'note',
              text: 'A window moves curfew for a block, or all blocks, on given nights: exam week. Administrators and chief wardens set them. A resident asks for a pass for one night, and a warden decides.',
            },
            {
              kind: 'table',
              title: 'Windows',
              rows: 'windows',
              empty: 'None.',
              columns: [
                { key: 'blockCode', label: 'Block' },
                { key: 'fromOn', label: 'From', kind: 'date' },
                { key: 'toOn', label: 'To', kind: 'date' },
                { key: 'untilTime', label: 'Curfew moves to' },
                { key: 'reason', label: 'Reason' },
              ],
            },
            {
              kind: 'form',
              title: 'Add a window',
              submit: 'Add',
              path: '/late-stay/windows',
              fields: [
                { name: 'blockId', label: 'Block', kind: 'select', options: 'blockOptions', optional: true },
                { name: 'fromOn', label: 'From', kind: 'date' },
                { name: 'toOn', label: 'To', kind: 'date', hint: 'Inclusive; at most 60 days' },
                { name: 'untilTime', label: 'Curfew moves to (HH:MM)', hint: '21:00 to 23:59' },
                { name: 'reason', label: 'Reason' },
              ],
            },
            {
              kind: 'form',
              title: 'Cancel a window',
              submit: 'Cancel',
              path: '/late-stay/windows/cancel',
              fields: [{ name: 'windowId', label: 'Window', kind: 'select', options: 'windowOptions' }],
            },
            {
              kind: 'table',
              title: 'Passes',
              rows: 'passes',
              empty: 'None.',
              columns: [
                { key: 'name', label: 'Resident' },
                { key: 'night', label: 'Night', kind: 'date' },
                { key: 'untilAt', label: 'Until', kind: 'when' },
                { key: 'status', label: 'Status', kind: 'status' },
                { key: 'reason', label: 'Reason' },
              ],
            },
            {
              kind: 'form',
              title: 'Decide a pass',
              submit: 'Decide',
              path: '/late-stay/passes/decide',
              fields: [
                { name: 'passId', label: 'Pass', kind: 'select', options: 'pendingOptions' },
                {
                  name: 'decision',
                  label: 'Decision',
                  kind: 'select',
                  options: [
                    { value: 'approved', label: 'approve' },
                    { value: 'refused', label: 'refuse' },
                  ],
                },
              ],
            },
          ],
  },

  {
    path: '/wardens',
    title: 'Wardens and curfew',
    menu: 'Wardens',
    roles: [...ADMIN],
    async load(actor) {
      const a = actor as Actor
      const [scopes, policy, blocks] = await Promise.all([listScopes(a), getPolicy(a), listBlocks(a)])
      const t = (v: string) => v.slice(0, 5)
      return {
        scopes: scopes.map((s) => ({ ...s, where: s.blockCode ? (s.floor != null ? `${s.blockCode}, floor ${s.floor}` : s.blockCode) : 'all' })),
        scopeOptions: scopes.map((s) => ({ value: s.id, label: `${s.name}: ${s.level}${s.blockCode ? ' ' + s.blockCode : ''}${s.floor != null ? ' floor ' + s.floor : ''}` })),
        blockOptions: blocks.map((b) => ({ value: b.id, label: `${b.code} - ${b.name}` })),
        blockCurfews: blocks.map((b) => ({ code: b.code, name: b.name })),
        policy: {
          curfewTime: t(policy.curfewTime),
          nudgeAfterMin: String(policy.nudgeAfterMin),
          wardenAfterMin: String(policy.wardenAfterMin),
          womensWardenAfterMin: String(policy.womensWardenAfterMin),
          guardianAfterMin: String(policy.guardianAfterMin),
          walkBackMin: String(policy.walkBackMin),
          caseWindowHours: String(policy.caseWindowHours),
          latePassLatestTime: t(policy.latePassLatestTime),
          presenceRetentionDays: String(policy.presenceRetentionDays),
          notifyWardenOnLibraryEntry: policy.notifyWardenOnLibraryEntry ? 'true' : 'false',
          scopedAccess: policy.scopedAccess ? 'true' : 'false',
        },
      }
    },
    sections: (data) => {
      const p = data.policy as Record<string, string>
      return [
        {
          kind: 'note',
          text: 'Scopes name who is told about which residents, and what a warden can see: a floor warden sees only that floor, a block warden only that block, the chief warden and administrators everything. Estate officers see no residents.',
        },
        {
          kind: 'table',
          title: 'Scopes',
          rows: 'scopes',
          empty: 'No scopes: every hostel staff member is told, then the administrators.',
          columns: [
            { key: 'name', label: 'Warden' },
            { key: 'level', label: 'Level', kind: 'status' },
            { key: 'where', label: 'Where' },
          ],
        },
        {
          kind: 'form',
          title: 'Add a scope',
          note: 'Floor needs a block and a floor; block needs a block; chief and estate need neither. The person must be hostel staff.',
          submit: 'Add',
          path: '/scopes',
          fields: [
            { name: 'userId', label: 'Warden', hint: 'Their user id' },
            {
              name: 'level',
              label: 'Level',
              kind: 'select',
              options: [
                { value: 'floor', label: 'floor' },
                { value: 'block', label: 'block' },
                { value: 'chief', label: 'chief' },
                { value: 'estate', label: 'estate' },
              ],
            },
            { name: 'blockId', label: 'Block', kind: 'select', options: 'blockOptions', optional: true },
            { name: 'floor', label: 'Floor', kind: 'number', optional: true },
          ],
        },
        {
          kind: 'form',
          title: 'Remove a scope',
          submit: 'Remove',
          path: '/scopes/remove',
          fields: [{ name: 'scopeId', label: 'Scope', kind: 'select', options: 'scopeOptions' }],
        },
        {
          kind: 'form',
          title: 'Curfew and ladder',
          note: 'Minutes count from the effective curfew. Library and class status counts only for residents whose hostel presence consent is given.',
          submit: 'Save',
          path: '/policy',
          method: 'PUT',
          fields: [
            { name: 'curfewTime', label: 'Curfew (HH:MM)', value: p.curfewTime },
            { name: 'nudgeAfterMin', label: 'Nudge the resident after (minutes)', kind: 'number', value: p.nudgeAfterMin },
            { name: 'wardenAfterMin', label: 'Tell the floor warden after', kind: 'number', value: p.wardenAfterMin },
            { name: 'womensWardenAfterMin', label: "Tell the floor warden in a women's block after", kind: 'number', value: p.womensWardenAfterMin },
            { name: 'guardianAfterMin', label: 'Tell guardians and chief wardens after', kind: 'number', value: p.guardianAfterMin },
            { name: 'walkBackMin', label: 'Library exit counts for (minutes)', kind: 'number', value: p.walkBackMin },
            { name: 'caseWindowHours', label: 'Cases open for (hours after curfew)', kind: 'number', value: p.caseWindowHours },
            { name: 'latePassLatestTime', label: 'Latest late pass (next day, HH:MM)', value: p.latePassLatestTime },
            { name: 'presenceRetentionDays', label: 'Keep presence history (days)', kind: 'number', value: p.presenceRetentionDays },
            { name: 'notifyWardenOnLibraryEntry', label: 'Tell the floor warden on every library entry', kind: 'select', options: [{ value: 'false', label: 'no' }, { value: 'true', label: 'yes' }], value: p.notifyWardenOnLibraryEntry },
            { name: 'scopedAccess', label: 'Scoped access', kind: 'select', options: [{ value: 'false', label: 'off' }, { value: 'true', label: 'on' }], value: p.scopedAccess, hint: 'When on, hostel staff without an assigned block or floor see no residents.' },
            { name: 'reason', label: 'Reason' },
          ],
        },
        {
          kind: 'form',
          title: 'A block\'s own curfew',
          submit: 'Set',
          path: '/blocks/curfew',
          fields: [
            { name: 'blockId', label: 'Block', kind: 'select', options: 'blockOptions' },
            { name: 'curfewTime', label: 'Curfew (HH:MM)' },
          ],
        },
      ]
    },
  },

  // --- the warden portal (P2-22b) -------------------------------------------------

  {
    path: '/night',
    title: 'Night attendance',
    menu: 'Night attendance',
    roles: [...WARDEN],
    async load(actor, req) {
      const a = actor as Actor
      const blocks = await listBlocks(a)
      const block = blocks.find((b) => b.id === param(req, 'blockId')) ?? blocks[0]
      if (!block) return { blocks: [], floors: [], exceptions: [], prefilled: [], residents: [] }
      const floorParam = param(req, 'floor')
      const floor = floorParam !== undefined && floorParam !== '' ? Number(floorParam) : undefined
      const [view, rooms] = await Promise.all([nightView(a, { blockId: block.id, floor }), listRooms(a, block.id)])
      const floors = [...new Set(rooms.map((r) => r.floor))].sort((x, y) => x - y)
      const rowOf = (r: (typeof view.exceptions)[number]) => ({
        ...r,
        who: r.name ?? r.studentId,
        past: r.minutesPastCurfew === null ? '' : `${r.minutesPastCurfew} min`,
        evidenceWords: r.evidence ? r.evidence.replace(/_/g, ' ') : '',
        open: r.caseId !== null,
      })
      return {
        blockId: block.id,
        night: view.night,
        curfewAt: view.curfewAt,
        summary: view.summary,
        exceptions: view.exceptions.map(rowOf),
        prefilled: view.prefilled.map(rowOf),
        residents: view.exceptions.map((r) => ({ value: r.studentId, label: `${r.room} — ${r.name ?? r.studentId}` })),
        blocks: blocks.map((b) => ({ label: b.code, href: `/m/hostel/night?blockId=${b.id}`, active: b.id === block.id })),
        floors: [
          { label: 'All floors', href: `/m/hostel/night?blockId=${block.id}`, active: floor === undefined },
          ...floors.map((f) => ({ label: `Floor ${f}`, href: `/m/hostel/night?blockId=${block.id}&floor=${f}`, active: f === floor })),
        ],
      }
    },
    sections: (data) => {
      const s = (data.summary ?? { residents: 0, accounted: 0, exceptions: 0 }) as { residents: number; accounted: number; exceptions: number }
      return [
        { kind: 'links', title: 'Block', links: data.blocks as never },
        { kind: 'links', title: 'Floor', links: data.floors as never },
        {
          kind: 'note',
          text:
            'Residents already accounted for by a check-in, leave, a late pass or, with consent, the library or a class are filled in. Only the exceptions below need you: verify each one at the door and mark them.',
        },
        {
          kind: 'figures',
          figures: [
            { label: 'Residents', value: String(s.residents) },
            { label: 'Accounted for', value: String(s.accounted), tone: 'clear' },
            { label: 'Exceptions', value: String(s.exceptions), tone: s.exceptions > 0 ? 'due' : 'clear' },
          ],
        },
        {
          kind: 'table',
          title: 'Exceptions',
          rows: 'exceptions',
          empty: 'Everybody is accounted for.',
          columns: [
            { key: 'room', label: 'Room', kind: 'code' },
            { key: 'who', label: 'Resident' },
            { key: 'label', label: 'Shown as' },
            { key: 'past', label: 'Past curfew', alertWhen: 'open' },
            { key: 'caseId', label: 'Case', kind: 'code' },
          ],
        },
        {
          kind: 'form',
          title: 'Mark an exception',
          note: 'Present or absent, after you have seen the bed. The register is the record of last resort.',
          submit: 'Record',
          path: '/rollcall/mark',
          fields: [
            { name: 'blockId', kind: 'hidden', label: '', value: String(data.blockId ?? '') },
            { name: 'studentId', label: 'Resident', kind: 'select', options: 'residents' },
            { name: 'status', label: 'Status', kind: 'select', options: [{ value: 'present', label: 'present' }, { value: 'absent', label: 'absent' }] },
            { name: 'note', label: 'Note', optional: true },
          ],
        },
        {
          kind: 'table',
          title: 'Accounted for',
          rows: 'prefilled',
          empty: 'Nobody yet.',
          columns: [
            { key: 'room', label: 'Room', kind: 'code' },
            { key: 'who', label: 'Resident' },
            { key: 'evidenceWords', label: 'Because' },
            { key: 'label', label: 'Shown as' },
          ],
        },
      ]
    },
  },

  {
    path: '/dashboard',
    title: 'Headcount',
    menu: 'Headcount',
    roles: [...WARDEN],
    async load(actor, req) {
      const a = actor as Actor
      const blockId = param(req, 'blockId') || undefined
      const status = param(req, 'status') || undefined
      const [view, blocks] = await Promise.all([dashboard(a, { blockId, status }), listBlocks(a)])
      const rows = view.blocks.flatMap((b) => [
        { block: b.code, floor: 'all', ...b.totals, emphasis: true },
        ...b.floors.map((f) => ({ block: b.code, floor: String(f.floor), ...f.totals, emphasis: false })),
      ])
      return {
        generatedAt: view.generatedAt,
        totals: view.totals,
        coverage: view.coverage,
        openCases: view.openCases,
        rows,
        alerts: view.alerts.map((x) => ({ ...x, kindWords: x.kind.replace(/_/g, ' ') })),
        listed: (view.residents ?? []).map((r) => ({ ...r })),
        status: status ?? '',
        blocks: [
          { label: 'All blocks', href: '/m/hostel/dashboard', active: !blockId },
          ...blocks.map((b) => ({ label: b.code, href: `/m/hostel/dashboard?blockId=${b.id}`, active: b.id === blockId })),
        ],
        statuses: ['in_hostel', 'in_library', 'in_class', 'out_of_campus', 'unknown'].map((v) => ({
          label: v.replace(/_/g, ' '),
          href: `/m/hostel/dashboard?${blockId ? `blockId=${blockId}&` : ''}status=${v}`,
          active: v === status,
        })),
      }
    },
    sections: (data) => {
      const t = data.totals as Record<string, number>
      const c = data.coverage as { given: number; total: number }
      return [
        { kind: 'links', title: 'Block', links: data.blocks as never },
        {
          kind: 'figures',
          figures: [
            { label: 'Residents', value: String(t.residents) },
            { label: 'In hostel', value: String(t.inHostel) },
            { label: 'In library', value: String(t.inLibrary) },
            { label: 'In class', value: String(t.inClass) },
            { label: 'Out of campus', value: String(t.outOfCampus) },
            { label: 'Unknown', value: String(t.unknown), tone: Number(t.unknown) > 0 ? 'due' : 'clear' },
          ],
        },
        { kind: 'note', text: `Presence consent recorded for ${c.given} of ${c.total} residents. Library and class status shows only for those residents.` },
        {
          kind: 'table',
          title: 'By block and floor',
          rows: 'rows',
          fixedOrder: true,
          emphasis: 'emphasis',
          empty: 'No residents in your blocks.',
          columns: [
            { key: 'block', label: 'Block', kind: 'code' },
            { key: 'floor', label: 'Floor' },
            { key: 'residents', label: 'Residents' },
            { key: 'inHostel', label: 'In hostel' },
            { key: 'inLibrary', label: 'In library' },
            { key: 'inClass', label: 'In class' },
            { key: 'outOfCampus', label: 'Out' },
            { key: 'unknown', label: 'Unknown' },
          ],
        },
        {
          kind: 'table',
          title: 'Alerts',
          rows: 'alerts',
          empty: 'No alerts.',
          columns: [
            { key: 'kindWords', label: 'Alert', alertWhen: 'name' },
            { key: 'name', label: 'Resident', href: '/m/hostel/resident?studentId={studentId}' },
            { key: 'room', label: 'Room', kind: 'code' },
            { key: 'since', label: 'Since', kind: 'when' },
          ],
        },
        { kind: 'links', title: 'List residents by status', links: data.statuses as never },
        ...(data.status
          ? [
              {
                kind: 'table' as const,
                title: `Residents: ${String(data.status).replace(/_/g, ' ')} (at most 200)`,
                rows: 'listed',
                empty: 'Nobody has this status.',
                columns: [
                  { key: 'name', label: 'Resident', href: '/m/hostel/resident?studentId={studentId}' },
                  { key: 'room', label: 'Room', kind: 'code' as const },
                  { key: 'label', label: 'Shown as' },
                ],
              },
            ]
          : []),
      ]
    },
  },

  {
    path: '/resident',
    title: 'Resident',
    menu: 'Resident',
    roles: [...WARDEN],
    async load(actor, req) {
      const a = actor as Actor
      const blocks = await listBlocks(a)
      const block = blocks.find((b) => b.id === param(req, 'blockId')) ?? blocks[0]
      const studentId = param(req, 'studentId')
      const rooms = block ? await listRooms(a, block.id) : []
      const base = {
        blocks: blocks.map((b) => ({ label: b.code, href: `/m/hostel/resident?blockId=${b.id}`, active: b.id === block?.id })),
        residents: rooms.flatMap((r) => r.residents.map((x) => ({ studentId: x.studentId, name: x.name ?? x.email, room: r.number, floor: r.floor }))),
      }
      if (!studentId) return { ...base, view: null }
      const v = await residentView(a, { studentId })
      return {
        ...base,
        view: true,
        studentId,
        name: v.name,
        where: v.block ? `${v.block}-${v.room}, floor ${v.floor}` : 'no bed',
        presence: v.presence.label,
        sharing: v.presence.sharing ? 'yes' : 'no',
        activePoints: v.discipline.activePoints,
        lateCount: v.lateComing.count,
        lateCases: v.lateComing.cases.map((c) => ({ ...c, minutes: c.minutesToResolution === null ? 'open' : `${c.minutesToResolution} min`, how: (c.resolution ?? '').replace(/_/g, ' ') })),
        records: v.discipline.records.map((r) => ({ ...r, state: r.withdrawnAt ? 'withdrawn' : 'active', actionWords: r.action.replace(/_/g, ' ') })),
        recordOptions: v.discipline.records.filter((r) => !r.withdrawnAt).map((r) => ({ value: r.id, label: `${r.points} points, ${r.action.replace(/_/g, ' ')}: ${r.reason.slice(0, 40)}` })),
        leave: v.leave,
        onLeaveNow: v.onLeaveNow ? 'yes' : 'no',
        emergencyContact: v.emergencyContact ?? 'not recorded',
        canRecord: v.canRecordDiscipline,
      }
    },
    sections: (data) => {
      if (!data.view) {
        return [
          { kind: 'links', title: 'Block', links: data.blocks as never },
          {
            kind: 'table',
            title: 'Residents',
            rows: 'residents',
            empty: 'Nobody is resident here (or in your scope).',
            columns: [
              { key: 'room', label: 'Room', kind: 'code' },
              { key: 'name', label: 'Resident', href: '/m/hostel/resident?studentId={studentId}' },
              { key: 'floor', label: 'Floor' },
            ],
          },
        ]
      }
      return [
        {
          kind: 'note',
          text: `${String(data.name)} lives in ${String(data.where)}. Shown as: ${String(data.presence)}. Library and class status shared: ${String(data.sharing)}. On leave now: ${String(data.onLeaveNow)}. Emergency contact: ${String(data.emergencyContact)}. Opening this page is logged.`,
        },
        {
          kind: 'figures',
          figures: [
            { label: 'Disciplinary points (last year)', value: String(data.activePoints), tone: Number(data.activePoints) > 0 ? 'due' : 'clear' },
            { label: 'Late-coming cases (90 days)', value: String(data.lateCount) },
          ],
        },
        {
          kind: 'table',
          title: 'Late-coming, last 90 days',
          rows: 'lateCases',
          empty: 'None.',
          columns: [
            { key: 'night', label: 'Night', kind: 'date' },
            { key: 'minutes', label: 'Time to resolution' },
            { key: 'how', label: 'Resolved by' },
          ],
        },
        {
          kind: 'table',
          title: 'Disciplinary records',
          rows: 'records',
          empty: 'None.',
          columns: [
            { key: 'createdAt', label: 'Recorded', kind: 'date' },
            { key: 'points', label: 'Points' },
            { key: 'actionWords', label: 'Action' },
            { key: 'reason', label: 'Reason' },
            { key: 'state', label: 'State', kind: 'status' },
            { key: 'withdrawReason', label: 'Withdrawn because' },
          ],
        },
        {
          kind: 'table',
          title: 'Leave',
          rows: 'leave',
          empty: 'No leave now or coming.',
          columns: [
            { key: 'fromOn', label: 'From', kind: 'date' },
            { key: 'toOn', label: 'To', kind: 'date' },
            { key: 'reason', label: 'Reason' },
          ],
        },
        ...(data.canRecord
          ? [
              {
                kind: 'form' as const,
                title: 'Record discipline',
                note: 'Block wardens, the chief warden and administrators only. A fine is only a record: no charge is raised. Audited.',
                submit: 'Record',
                path: '/discipline',
                fields: [
                  { name: 'studentId', kind: 'hidden' as const, label: '', value: String(data.studentId) },
                  { name: 'points', label: 'Points (1 to 20)', kind: 'number' as const },
                  {
                    name: 'action',
                    label: 'Action',
                    kind: 'select' as const,
                    options: [
                      { value: 'warning', label: 'warning' },
                      { value: 'written_warning', label: 'written warning' },
                      { value: 'fine', label: 'fine' },
                      { value: 'suspension', label: 'suspension' },
                      { value: 'other', label: 'other' },
                    ],
                  },
                  { name: 'reason', label: 'Reason' },
                ],
              },
              {
                kind: 'form' as const,
                title: 'Withdraw a record',
                note: 'Chief warden and administrators only. The record stays on file but stops counting.',
                submit: 'Withdraw',
                path: '/discipline/withdraw',
                fields: [
                  { name: 'id', label: 'Record', kind: 'select' as const, options: 'recordOptions' },
                  { name: 'reason', label: 'Reason' },
                ],
              },
            ]
          : []),
      ]
    },
  },

  {
    path: '/room',
    title: 'Room',
    menu: 'Room',
    roles: [...WARDEN],
    async load(actor, req) {
      const a = actor as Actor
      const blocks = await listBlocks(a)
      const block = blocks.find((b) => b.id === param(req, 'blockId')) ?? blocks[0]
      const roomId = param(req, 'roomId')
      const rooms = block ? await listRooms(a, block.id) : []
      const base = {
        blocks: blocks.map((b) => ({ label: b.code, href: `/m/hostel/room?blockId=${b.id}`, active: b.id === block?.id })),
        rooms: rooms.map((r) => ({ id: r.id, number: r.number, floor: r.floor, occupied: `${r.occupied} of ${r.capacity}` })),
      }
      if (!roomId) return { ...base, view: null }
      const v = await roomView(a, { roomId })
      return {
        ...base,
        view: true,
        title: `${v.block.code}-${v.number}`,
        floor: v.floor,
        capacity: v.capacity,
        occupied: v.occupied,
        occupants: v.occupants,
      }
    },
    sections: (data) => {
      if (!data.view) {
        return [
          { kind: 'links', title: 'Block', links: data.blocks as never },
          {
            kind: 'table',
            title: 'Rooms',
            rows: 'rooms',
            empty: 'No rooms in your scope.',
            columns: [
              { key: 'number', label: 'Room', kind: 'code', href: '/m/hostel/room?roomId={id}' },
              { key: 'floor', label: 'Floor' },
              { key: 'occupied', label: 'Beds taken' },
            ],
          },
        ]
      }
      return [
        {
          kind: 'figures',
          figures: [
            { label: `Room ${String(data.title)}, floor ${String(data.floor)}`, value: `${String(data.occupied)} of ${String(data.capacity)}` },
          ],
        },
        {
          kind: 'table',
          title: 'Who sleeps here',
          rows: 'occupants',
          empty: 'Nobody.',
          columns: [
            { key: 'name', label: 'Resident', href: '/m/hostel/resident?studentId={studentId}' },
            { key: 'allocatedOn', label: 'Since', kind: 'date' },
          ],
        },
        { kind: 'note', text: 'Open maintenance tickets and the condition checklist of the room are not available yet.' },
      ]
    },
  },

  {
    path: '/me',
    title: 'My hostel',
    menu: 'My hostel',
    roles: ['student'],
    async load(actor) {
      const a = actor as Actor
      const s = await myHostel(a)
      return {
        allocated: s.allocated,
        block: s.blockName ? `${s.blockCode} — ${s.blockName}` : '-',
        room: s.roomNumber ?? '-',
        floor: String(s.floor ?? 0),
        roommates: s.roommates.map((r) => r.name).filter(Boolean).join(', '),
        nights: s.recentNights,
        leave: s.upcomingLeave,
        presence: s.presence ? s.presence.label : '',
        sharing: s.presence ? (s.presence.sharing ? 'on' : 'off') : '',
        notice: s.policyNotice,
        request: s.roomRequest
          ? `Your room ${s.roomRequest.kind} request is ${s.roomRequest.status}${s.roomRequest.peerStatus && s.roomRequest.status === 'requested' ? ` (the other resident: ${s.roomRequest.peerStatus})` : ''}${s.roomRequest.decisionReason ? `: ${s.roomRequest.decisionReason}` : ''}.`
          : '',
      }
    },
    sections: (data) =>
      data.allocated
        ? [
            {
              kind: 'figures',
              figures: [
                { label: 'Block', value: String(data.block) },
                { label: 'Room', value: String(data.room) },
                { label: 'Floor', value: String(data.floor) },
              ],
            },
            ...(data.roommates
              ? [{ kind: 'note' as const, text: `Sharing with ${String(data.roommates)}.` }]
              : []),
            {
              kind: 'figures' as const,
              title: 'Presence',
              figures: [
                { label: 'Where the hostel thinks you are', value: String(data.presence || 'Unknown') },
                { label: 'Library and class status shared', value: String(data.sharing || 'off') },
              ],
            },
            { kind: 'note' as const, text: String(data.notice) },
            ...(data.request ? [{ kind: 'note' as const, text: String(data.request) }] : []),
            {
              kind: 'links' as const,
              links: [
                { label: 'Ask for a late-stay pass', href: '/m/hostel/late-stay' },
                { label: 'Room requests', href: '/m/hostel/requests' },
                { label: 'Mess', href: '/m/hostel/mess' },
              ],
            },
            {
              kind: 'table',
              title: 'Leave on record',
              rows: 'leave',
              empty: 'None.',
              columns: [
                { key: 'fromOn', label: 'From', kind: 'date' },
                { key: 'toOn', label: 'To', kind: 'date' },
                { key: 'reason', label: 'Reason' },
              ],
            },
            {
              kind: 'table',
              title: 'Recent nights',
              rows: 'nights',
              empty: 'Nothing recorded yet.',
              columns: [
                { key: 'onNight', label: 'Night', kind: 'date' },
                { key: 'status', label: 'Status', kind: 'status' },
                { key: 'method', label: 'How' },
              ],
            },
          ]
        : [
            {
              kind: 'note',
              text:
                'No room is allocated to you. The hostel office allocates beds; ' +
                'this page fills in once yours is.',
            },
          ],
  },
  // Maintenance tickets (P2-22c).
  {
    path: '/tickets',
    title: 'Maintenance',
    menu: 'Maintenance',
    roles: [...WARDEN, 'student'],
    async load(actor, req) {
      const a = actor as Actor
      const student = a.role === 'student'
      const id = param(req, 'id')
      const detail = id ? await ticketView(a, { id }) : null
      const [cats, list, place, rooms, blocks] = await Promise.all([
        categories(a),
        detail ? Promise.resolve(null) : listTickets(a, { status: param(req, 'status'), category: param(req, 'category') }, ticketPage(req, 'tickets')),
        student ? myPlace(a) : Promise.resolve(null),
        student || detail ? Promise.resolve([]) : listRooms(a),
        student || detail ? Promise.resolve([]) : listBlocks(a),
      ])
      const catOptions = cats.filter((c) => c.active).map((c) => ({ value: c.code, label: c.label }))
      const left = detail?.sla.minutesLeft ?? 0
      const span = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`)
      return {
        student,
        detail: detail ? true : null,
        ticketId: id ?? '',
        catOptions,
        statusOptions: ['open', 'acknowledged', 'in_progress', 'resolved', 'closed', 'cancelled'].map((s) => ({ value: s, label: s.replace('_', ' ') })),
        tickets: (list?.rows ?? []).map((t) => ({ ...t, place: `${t.blockCode}-${t.room}`, href: `/m/hostel/tickets?id=${t.id}` })),
        ticketsPage: { total: list?.total ?? 0, next: list?.next ?? null },
        roomId: place?.roomId ?? '',
        blockId: place?.blockId ?? '',
        floor: place ? String(place.floor) : '',
        placeLabel: place?.label ?? '',
        roomOptions: rooms.map((r) => ({ value: r.id, label: `${r.blockCode}-${r.number}` })),
        blockOptions: blocks.map((b) => ({ value: b.id, label: `${b.code} - ${b.name}` })),
        priorityOptions: ['low', 'normal', 'high', 'urgent'].map((p) => ({ value: p, label: p })),
        ...(detail
          ? {
              t: detail.ticket,
              can: detail.can,
              summary: `${detail.ticket.ref}: ${detail.ticket.title}. ${detail.ticket.categoryLabel}, ${detail.ticket.priority}, at ${detail.ticket.blockCode}-${detail.ticket.room}, floor ${detail.ticket.floor}. Status ${detail.ticket.status.replace('_', ' ')}, now with the ${detail.ticket.levelLabel}. Raised by ${detail.ticket.raisedByName ?? 'unknown'}.`,
              slaLine: ['closed', 'cancelled'].includes(detail.ticket.status) ? 'Finished.' : left >= 0 ? `Due in ${span(left)}` : `Overdue by ${span(-left)}`,
              events: detail.events.map((e) => ({ ...e, who: e.actorName ?? 'the system', what: e.kind.replace(/_/g, ' '), levels: e.toLevel === null ? '' : `${e.fromLevel ?? ''} to ${e.toLevel}` })),
              photoLinks: detail.photos.map((p, i) => ({ label: `Photo ${i + 1}: ${p.name}`, href: `/api/v1/modules/hostel/tickets/photo?id=${p.id}` })),
            }
          : {}),
      }
    },
    sections: (data) => {
      const ticketField = { name: 'ticketId', kind: 'hidden' as const, label: '', value: String(data.ticketId) }
      if (data.detail) {
        const can = data.can as Record<string, boolean>
        return [
          { kind: 'note' as const, text: String(data.summary) },
          { kind: 'note' as const, tone: String(data.slaLine).startsWith('Overdue') ? ('warn' as const) : ('info' as const), text: String(data.slaLine) },
          { kind: 'prose' as const, title: 'What is wrong', text: String((data.t as { description: string }).description) },
          { kind: 'links' as const, title: 'Photos', links: data.photoLinks as never },
          {
            kind: 'table' as const,
            title: 'History',
            rows: 'events',
            fixedOrder: true,
            empty: 'Nothing yet.',
            columns: [
              { key: 'at', label: 'When', kind: 'when' as const },
              { key: 'what', label: 'What' },
              { key: 'who', label: 'By' },
              { key: 'levels', label: 'Level' },
              { key: 'reason', label: 'Reason' },
            ],
          },
          { kind: 'form' as const, title: 'Add a photo', submit: 'Add', path: '/tickets/photos', placement: 'inline' as const, fields: [ticketField, { name: 'file', label: 'Photo', kind: 'file' as const, accept: 'image/png,image/jpeg', hint: 'PNG or JPEG, up to 5 MB; its location data is removed' }] },
          ...(can.acknowledge ? [{ kind: 'form' as const, title: 'Take this ticket', submit: 'Take it', path: '/tickets/acknowledge', placement: 'inline' as const, fields: [ticketField] }] : []),
          ...(can.setStatus ? [{ kind: 'form' as const, title: 'Work has started', submit: 'In progress', path: '/tickets/status', placement: 'inline' as const, fields: [ticketField, { name: 'status', kind: 'hidden' as const, label: '', value: 'in_progress' }] }] : []),
          ...(can.resolve ? [{ kind: 'form' as const, title: 'Resolve', submit: 'Resolve', path: '/tickets/status', placement: 'inline' as const, fields: [ticketField, { name: 'status', kind: 'hidden' as const, label: '', value: 'resolved' }, { name: 'note', label: 'What was done', kind: 'textarea' as const, hint: '5 to 500 characters' }] }] : []),
          ...(can.escalate ? [{ kind: 'form' as const, title: 'Pass it up', submit: 'Escalate', path: '/tickets/escalate', placement: 'inline' as const, fields: [ticketField, { name: 'reason', label: 'Why', kind: 'textarea' as const, hint: '5 to 500 characters' }] }] : []),
          ...(can.cancel ? [{ kind: 'form' as const, title: 'Cancel', submit: 'Cancel ticket', path: '/tickets/cancel', placement: 'inline' as const, fields: [ticketField, { name: 'reason', label: 'Why', optional: true, hint: 'Wardens must give a reason' }] }] : []),
          ...(can.confirm ? [{ kind: 'form' as const, title: 'It is fixed', submit: 'Confirm', path: '/tickets/confirm', placement: 'inline' as const, fields: [ticketField, { name: 'rating', label: 'Rating', kind: 'select' as const, options: [5, 4, 3, 2, 1].map((n) => ({ value: String(n), label: `${n} of 5` })) }, { name: 'comment', label: 'Comment', optional: true }] }] : []),
          ...(can.reopen ? [{ kind: 'form' as const, title: 'It is not fixed', submit: 'Reopen', path: '/tickets/reopen', placement: 'inline' as const, fields: [ticketField, { name: 'reason', label: 'What is still wrong', kind: 'textarea' as const, hint: '5 to 500 characters' }] }] : []),
        ]
      }
      const raise = (title: string, where: { name: string; label: string; kind?: 'select' | 'hidden' | 'number'; options?: string; value?: string }[]) => ({
        kind: 'form' as const,
        title,
        submit: 'Report',
        path: '/tickets',
        placement: 'inline' as const,
        fields: [
          { name: 'category', label: 'Kind of problem', kind: 'select' as const, options: 'catOptions' },
          { name: 'priority', label: 'How urgent', kind: 'select' as const, options: 'priorityOptions', value: 'normal' },
          { name: 'title', label: 'Short title' },
          { name: 'description', label: 'What is wrong', kind: 'textarea' as const },
          ...where,
        ],
      })
      return [
        {
          kind: 'form' as const,
          title: 'Filter',
          submit: 'Show',
          path: '/tickets',
          method: 'GET' as const,
          fields: [
            { name: 'status', label: 'Status', kind: 'select' as const, options: 'statusOptions', optional: true },
            { name: 'category', label: 'Kind', kind: 'select' as const, options: 'catOptions', optional: true },
          ],
        },
        {
          kind: 'table' as const,
          title: data.student ? 'My tickets' : 'Tickets',
          rows: 'tickets',
          paging: { data: 'ticketsPage', sorts: ['created', 'due', 'status'] },
          empty: 'None.',
          columns: [
            { key: 'ref', label: 'Ticket', kind: 'code' as const, href: '{href}' },
            { key: 'title', label: 'Problem' },
            { key: 'categoryLabel', label: 'Kind' },
            { key: 'place', label: 'Where' },
            { key: 'status', label: 'Status', kind: 'status' as const },
            { key: 'dueAt', label: 'Due', kind: 'when' as const, alertWhen: 'overdue' },
          ],
        },
        ...(data.student
          ? [
              ...(data.roomId ? [raise(`Report a problem in my room (${String(data.placeLabel)})`, [{ name: 'roomId', kind: 'hidden' as const, label: '', value: String(data.roomId) }])] : []),
              ...(data.roomId
                ? [raise('Report a problem in the common area of my floor', [{ name: 'blockId', kind: 'hidden' as const, label: '', value: String(data.blockId) }, { name: 'floor', kind: 'hidden' as const, label: '', value: String(data.floor) }])]
                : []),
            ]
          : [
              raise('Report a problem in a room', [{ name: 'roomId', label: 'Room', kind: 'select' as const, options: 'roomOptions' }]),
              raise('Report a problem in a common area', [{ name: 'blockId', label: 'Block', kind: 'select' as const, options: 'blockOptions' }, { name: 'floor', label: 'Floor', kind: 'number' as const }]),
            ]),
      ]
    },
  },

  {
    path: '/ticket-settings',
    title: 'Maintenance settings',
    menu: 'Maintenance settings',
    roles: [...ADMIN],
    async load(actor) {
      const cats = await categories(actor as Actor)
      return {
        cats: cats.map((c) => ({ ...c, active: c.active ? 'yes' : 'no' })),
        existing: cats.map((c) => ({ code: c.code, label: c.label, resolveMinutes: String(c.resolveMinutes), escalateAfterMinutes: String(c.escalateAfterMinutes), active: c.active ? 'yes' : 'no' })),
      }
    },
    sections: () => [
      { kind: 'note', text: 'How long each kind of problem may take, and how long it waits at one level of the chain before it is passed up (floor warden, block warden, chief warden, estate officer, administrator). Urgent halves both times, low adds half again. The clock runs day and night.' },
      {
        kind: 'table',
        title: 'Kinds of problem',
        rows: 'cats',
        fixedOrder: true,
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'label', label: 'Name' },
          { key: 'resolveMinutes', label: 'Fix within (minutes)' },
          { key: 'escalateAfterMinutes', label: 'Pass up after (minutes)' },
          { key: 'active', label: 'In use' },
        ],
      },
      {
        kind: 'form',
        title: 'Change service times',
        note: 'Each row replaces the kind with that code, or adds a new one. Fix within is 30 to 43,200 minutes; pass up after is 15 minutes up to the fix time.',
        submit: 'Save',
        method: 'PUT',
        path: '/tickets/categories',
        placement: 'inline',
        fields: [
          {
            name: 'categories',
            label: 'Kinds',
            kind: 'lines',
            value: 'existing',
            lineCount: 10,
            columns: [
              { name: 'code', label: 'Code' },
              { name: 'label', label: 'Name' },
              { name: 'resolveMinutes', label: 'Fix within (min)', kind: 'number' },
              { name: 'escalateAfterMinutes', label: 'Pass up after (min)', kind: 'number' },
              { name: 'active', label: 'In use', kind: 'select', options: [{ value: 'yes', label: 'yes' }, { value: 'no', label: 'no' }] },
            ],
          },
        ],
      },
    ],
  },

]

export const pages: PluginPage[] = [...hostelPages, ...messPages].map(refusedAsNote)
