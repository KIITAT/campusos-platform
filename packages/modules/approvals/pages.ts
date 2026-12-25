import type { PluginPage } from '@campusos/module-framework'
import { ADMIN, STAFF, delegations, inbox, inboxRow, rules, staffChoices } from './api'
import { describeStep } from './api/text'
import { field, form, hidden, pick, screen, table } from './ui'

const role = (value: string) => ({ value, label: value.replaceAll('_', ' ') })
const STAFF_ROLE_OPTIONS = [
  'institution_admin', 'hod', 'faculty', 'accounts_staff', 'library_staff', 'hostel_staff', 'super_admin',
].map(role)
const KIND_OPTIONS = [
  { value: 'role', label: 'a role' },
  { value: 'user', label: 'a person' },
  { value: 'set', label: 'a group' },
]

const stepFields = (n: number) => [
  pick(`step${n}Kind`, `Step ${n}: who approves`, KIND_OPTIONS, n > 1),
  field(`step${n}Approver`, `Step ${n}: role, person's id or group`, 'text', n > 1, 'a role (hod, accounts_staff…), a person\'s id, or a group: finance_approver'),
  field(`step${n}SlaHours`, `Step ${n}: hours allowed`, 'number', true),
  pick(`step${n}EscalateTo`, `Step ${n}: then ask`, [{ value: '', label: 'nobody' }, ...STAFF_ROLE_OPTIONS], true),
]

export const pages: PluginPage[] = [
  screen({
    path: '/', title: 'Approvals', menu: 'Approvals', roles: [...STAFF],
    load: async (actor) => ({
      waiting: (await inbox(actor)).map((r) => ({ ...r, stepText: `${r.step} of ${r.steps}`, open: 'Open' })),
    }),
    sections: () => [
      { kind: 'note', text: 'Everything waiting for your decision. Open one to approve it or to say why you refuse it.' },
      table('Waiting for you', 'waiting', [
        { key: 'label', label: 'Document' },
        { key: 'title', label: 'Title', href: '/m/approvals/request?id={requestId}' },
        { key: 'amountPaise', label: 'Amount', kind: 'money' },
        { key: 'stepText', label: 'Step' },
        { key: 'since', label: 'Waiting since', kind: 'when' },
        { key: 'dueAt', label: 'Due', kind: 'when', alertWhen: 'overdue' },
        { key: 'open', label: 'Document', href: '{href}' },
      ], 'Nothing is waiting for you.'),
    ],
  }),
  screen({
    path: '/request', title: 'Approval', roles: [...STAFF],
    load: async (actor, request) => {
      const id = new URL(request.url).searchParams.get('id')
      return { row: id ? await inboxRow(actor, id) : null }
    },
    sections: (data) => {
      const row = data.row
      if (!row) {
        return [
          { kind: 'note', text: 'This is not waiting for you: it was decided, or it is for someone else.' },
          { kind: 'shortcuts', items: [{ label: 'Approvals', href: '/m/approvals' }] },
        ]
      }
      return [
        {
          kind: 'figures',
          figures: [
            { label: 'Document', value: row.label },
            { label: 'Step', value: `${row.step} of ${row.steps}` },
            { label: 'Waiting since', value: new Date(row.since).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) },
            ...(row.onBehalfOf ? [{ label: 'You decide', value: 'on behalf of a colleague' }] : []),
          ],
        },
        { kind: 'prose', title: row.title, text: row.decideInModule
          ? 'Open the document to check it.'
          : 'Open the document to check it, then approve it here, or refuse it and say why.' },
        { kind: 'shortcuts', items: [{ label: 'Open the document', href: row.href }] },
        ...(row.decideInModule
          ? [{ kind: 'note' as const, text: 'Open the document to decide. It is carried out as soon as it is approved.' }]
          : [
            form('Approve', '/decide', [hidden('requestId', row.requestId), hidden('step', String(row.step)), hidden('decision', 'approved'), field('note', 'Note', 'text', true)], STAFF),
            form('Refuse', '/decide', [hidden('requestId', row.requestId), hidden('step', String(row.step)), hidden('decision', 'rejected'), field('note', 'Why it is refused', 'textarea')], STAFF),
          ]),
      ]
    },
  }),
  screen({
    path: '/rules', title: 'Approval rules', menu: 'Approval rules', roles: [...ADMIN],
    load: async (actor) => {
      const r = await rules(actor)
      return {
        rules: r.rules.map((x) => ({
          id: x.id, label: x.label, from: x.minAmountPaise, route: x.steps.map(describeStep).join(' → '),
        })),
        ruleOptions: r.rules.map((x) => ({ value: x.id!, label: `${x.label} from ${x.minAmountPaise / 100}` })),
        docTypeOptions: r.docTypes.map((d) => ({ value: d.docType, label: d.label })),
      }
    },
    sections: () => [
      { kind: 'note', text: 'A document falls under the rule with the greatest "from" amount that is not above its value. Steps run in order, and one person cannot approve two steps. Where a document type must be approved and no rule is set, one administrator approves.' },
      table('Rules', 'rules', [
        { key: 'label', label: 'Document' },
        { key: 'from', label: 'From amount', kind: 'money' },
        { key: 'route', label: 'Who approves, in order' },
      ], 'No rules yet.'),
      form('Remove a rule', '/rules/remove', [pick('id', 'Rule', 'ruleOptions')]),
      form('Set a rule', '/rules', [
        pick('docType', 'Document', 'docTypeOptions'),
        field('minAmount', 'From amount (₹)', 'money'),
        ...stepFields(1), ...stepFields(2), ...stepFields(3), ...stepFields(4), ...stepFields(5),
      ]),
    ],
  }),
  screen({
    path: '/delegations', title: 'Delegations', menu: 'Delegations', roles: [...STAFF],
    load: async (actor) => {
      const isAdmin = ADMIN.includes(actor.role)
      const [list, staff] = await Promise.all([delegations(actor), isAdmin ? staffChoices(actor) : []])
      return {
        list: list.map((d) => ({ ...d, who: `${d.delegatorName ?? d.delegatorId} → ${d.delegateName ?? d.delegateId}`, state: d.active ? 'active' : d.revokedAt ? 'revoked' : 'not now' })),
        revocable: list.filter((d) => !d.revokedAt).map((d) => ({ value: d.id, label: `${d.delegatorName ?? d.delegatorId} → ${d.delegateName ?? d.delegateId} (${d.startsOn} to ${d.endsOn})` })),
        staff: staff.map((s) => ({ value: s.id, label: `${s.name ?? s.id} · ${s.role.replaceAll('_', ' ')}` })),
        isAdmin,
        canDelegateForOthers: actor.role === 'super_admin',
      }
    },
    sections: (data) => [
      { kind: 'note', text: 'While a delegation lasts, your colleague sees your approvals and decides them in your name. It lasts at most 90 days, and you can take it back at any time.' },
      table('Delegations', 'list', [
        { key: 'who', label: 'From → to' },
        { key: 'startsOn', label: 'From', kind: 'date' },
        { key: 'endsOn', label: 'To', kind: 'date' },
        { key: 'reason', label: 'Why' },
        { key: 'state', label: 'State', kind: 'status' },
      ], 'No delegations.'),
      form('Revoke a delegation', '/delegations/revoke', [pick('id', 'Delegation', 'revocable')], STAFF),
      form('Delegate', '/delegations', [
        ...(data.canDelegateForOthers ? [pick('delegatorId', 'On behalf of (leave empty for yourself)', 'staff', true)] : []),
        data.isAdmin ? pick('delegateId', 'Hand my approvals to', 'staff') : field('delegateId', 'Colleague’s work email or staff ID', 'text'),
        field('startsOn', 'From', 'date'),
        field('endsOn', 'To', 'date'),
        field('reason', 'Why', 'text'),
      ], STAFF),
    ],
  }),
]
