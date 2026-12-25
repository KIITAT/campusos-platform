import { ADMIN, param, requiredParam, STAFF, type PluginColumn, type PluginField, type PluginPage, type PluginSection, type Role } from '@campusos/module-framework'
import { withTenant } from '@campusos/db'
import { dayFrom, groupChoices, MAX_GROUPS, hrOn, listTrainings, manageView, myTrainings, openEntries, register, registerPage, searchPeople, STATE_WORDS, tenantOf, todayOf, trainingView, type TrainingState, type TrainingView } from './api'

const GRID = 200
const BASE = '/m/learning/training'
/** A super admin belongs to no institution, so has no training of their own. */
export const WITH_TRAINING: Role[] = STAFF.filter((r) => r !== 'super_admin')

const hidden = (name: string, value: string): PluginField => ({ name, label: '', kind: 'hidden', value })
const yesNo = [{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]

function trainingFields(t?: { title: string; body: string; linkUrl: string | null; finish: string; days: number }): PluginField[] {
  return [
    { name: 'title', label: 'Title', value: t?.title },
    { name: 'body', label: 'Text', kind: 'textarea', rows: 6, optional: true, value: t?.body, hint: 'Plain text, at most 4,000 characters.' },
    { name: 'link', label: 'Link', optional: true, value: t?.linkUrl ?? undefined, hint: 'Starts with https://' },
    { name: 'finish', label: 'How it is finished', kind: 'select', value: t?.finish ?? 'self', options: [{ value: 'self', label: 'The person confirms it' }, { value: 'recorded', label: 'The office records it' }] },
    { name: 'days', label: 'Days to do it', kind: 'number', value: String(t?.days ?? 30) },
  ]
}

const myList: PluginPage = {
  path: '/training',
  title: 'My training',
  menu: 'My training',
  roles: WITH_TRAINING,
  async load(actor) {
    const rows = await myTrainings(actor)
    const open = rows.filter((r) => r.completedOn === null)
    return {
      todo: open.map((r) => ({ ...r, stateWord: r.state === 'overdue' ? 'Overdue' : 'Open', late: r.state === 'overdue' })),
      finished: rows.filter((r) => r.completedOn !== null),
    }
  },
  sections() {
    const title: PluginColumn = { key: 'title', label: 'Training', href: `${BASE}/item?trainingId={trainingId}` }
    return [
      { kind: 'table', title: 'To do', rows: 'todo', empty: 'You have no training to do.', fixedOrder: true, columns: [title, { key: 'dueOn', label: 'Due', kind: 'date' }, { key: 'stateWord', label: 'State', alertWhen: 'late' }] },
      { kind: 'table', title: 'Finished', rows: 'finished', empty: 'Nothing finished yet.', fixedOrder: true, columns: [title, { key: 'completedOn', label: 'Day', kind: 'date' }, { key: 'note', label: 'Note' }] },
    ]
  },
}

const item: PluginPage = {
  path: '/training/item',
  title: 'Training',
  roles: [...STAFF],
  async load(actor, req) {
    return { training: await trainingView(actor, requiredParam(req, 'trainingId')) }
  },
  sections(data) {
    const t = data.training as TrainingView
    const sections: PluginSection[] = [{ kind: 'prose', title: t.title, text: t.body }]
    if (t.entry) {
      sections.push({
        kind: 'figures',
        figures: [
          { label: 'Due', value: t.entry.dueOn },
          { label: 'State', value: t.entry.completedOn ? `Done on ${t.entry.completedOn}` : STATE_WORDS[t.entry.state] },
        ],
      })
    }
    if (t.linkHost) sections.push({ kind: 'links', links: [{ label: `Open ${t.linkHost}`, href: `/api/v1/modules/learning/training/link?trainingId=${t.trainingId}` }] })
    if (!t.entry || t.entry.completedOn) return sections
    if (t.finish === 'recorded') return [...sections, { kind: 'note', text: 'The office records this one after the course.' }]
    return [...sections, {
      kind: 'form',
      submit: 'I have finished',
      note: 'Press this only after you have read it or taken the course.',
      path: '/training/finish',
      placement: 'inline',
      fields: [hidden('enrolmentId', t.entry.id), hidden('revision', String(t.revision))],
    }]
  },
}

const manage: PluginPage = {
  path: '/training/manage',
  title: 'Training',
  menu: 'Training',
  roles: [...ADMIN],
  async load(actor) {
    const trainings = await listTrainings(actor)
    const hr = await withTenant(tenantOf(actor), (tx) => hrOn(tx, tenantOf(actor)))
    return { hr, trainings: trainings.map((t) => ({ ...t, closedWord: t.closed ? 'Closed' : '' })) }
  },
  sections(data) {
    const note: PluginSection[] = data.hr ? [] : [{ kind: 'note', text: 'Only people with a login are listed. Switch on Staff to record training for people without one.' }]
    return [...note, {
      kind: 'table',
      rows: 'trainings',
      empty: 'No training yet.',
      columns: [
        { key: 'title', label: 'Training', href: `${BASE}/register?trainingId={id}` },
        { key: 'people', label: 'Entries' },
        { key: 'done', label: 'Done' },
        { key: 'overdue', label: 'Overdue' },
        { key: 'closedWord', label: 'Closed' },
      ],
    }, { kind: 'form', title: 'New training', submit: 'Add', path: '/training/add', placement: 'action', keepTyped: true, fields: trainingFields() }]
  },
}

const STATES = Object.entries(STATE_WORDS) as [TrainingState, string][]

const registerView: PluginPage = {
  path: '/training/register',
  title: 'Training register',
  roles: [...ADMIN],
  async load(actor, req) {
    const trainingId = requiredParam(req, 'trainingId')
    const asked = param(req, 'state')
    const state = STATES.find(([value]) => value === asked)?.[0]
    const training = await manageView(actor, trainingId)
    const got = await register(actor, trainingId, state, registerPage(req, 'entries'))
    return {
      trainingId,
      state: state ?? '',
      training,
      groupNames: training.groups,
      defaultDue: dayFrom(training.today, training.days),
      groups: training.closed ? [] : await groupChoices(actor),
      counts: got.counts,
      entriesPage: { total: got.total, next: got.next },
      entries: got.rows.map((r) => ({ ...r, stateWord: STATE_WORDS[r.state], late: r.state === 'overdue', versionText: r.version === null ? '' : String(r.version) })),
    }
  },
  sections(data) {
    const t = data.training as Awaited<ReturnType<typeof manageView>>
    const trainingId = data.trainingId as string
    const counts = data.counts as Record<TrainingState, number>
    const sections: PluginSection[] = [
      { kind: 'figures', figures: [{ label: 'Training', value: t.title }, ...(['open', 'overdue', 'done', 'left'] as const).map((s) => ({ label: STATE_WORDS[s], value: String(counts[s]) }))] },
      {
        kind: 'form',
        method: 'GET',
        path: '/training/register',
        submit: 'Show',
        fields: [
          hidden('trainingId', trainingId),
          { name: 'state', label: 'State', kind: 'select', optional: true, options: STATES.map(([value, label]) => ({ value, label })), value: (data.state as string) || undefined },
        ],
      },
      {
        kind: 'table',
        rows: 'entries',
        empty: 'Nobody has this training yet.',
        paging: { data: 'entriesPage', sorts: ['name'] },
        bulk: [{ label: 'Cancel', path: '/training/cancel', idKey: 'id', tone: 'danger', fields: [{ name: 'reason', label: 'Reason' }] }],
        columns: [
          { key: 'name', label: 'Name' },
          { key: 'department', label: 'Department' },
          { key: 'designation', label: 'Designation' },
          { key: 'assignedOn', label: 'Assigned', kind: 'date' },
          { key: 'dueOn', label: 'Due', kind: 'date' },
          { key: 'stateWord', label: 'State', alertWhen: 'late' },
          { key: 'completedOn', label: 'Finished', kind: 'date' },
          { key: 'by', label: 'By' },
          { key: 'versionText', label: 'Version' },
          { key: 'note', label: 'Note' },
        ],
      },
    ]
    if (t.closed) return [...sections, { kind: 'note', text: 'This training is closed.' }]
    sections.push({ kind: 'links', links: [{ label: 'Record as done', href: `${BASE}/record?trainingId=${trainingId}` }, { label: 'Choose single people', href: `${BASE}/people?trainingId=${trainingId}` }] })
    sections.push({
      kind: 'form',
      title: 'Assign',
      submit: 'Assign',
      path: '/training/assign',
      placement: 'action',
      fields: [
        hidden('trainingId', trainingId),
        { name: 'group', label: 'Who', kind: 'select', options: 'groups' },
        { name: 'dueOn', label: 'Due', kind: 'date', value: data.defaultDue as string },
        { name: 'again', label: 'Also people who finished it before', kind: 'select', options: yesNo, value: 'no' },
        { name: 'later', label: 'Also for people who join later', kind: 'select', options: [...yesNo].reverse(), value: 'yes' },
      ],
    })
    if ((data.groups as unknown[]).length === MAX_GROUPS) sections.push({ kind: 'note', text: `Only the first ${MAX_GROUPS} choices are listed. Assign others under Choose single people.` })
    const groupNames = data.groupNames as string[]
    if (groupNames.length > 0) {
      sections.push({
        kind: 'form',
        title: 'Add new people',
        note: `Adds everyone who joined these groups since: ${groupNames.join(', ')}.`,
        submit: 'Add new people',
        path: '/training/assign',
        placement: 'action',
        fields: [hidden('trainingId', trainingId), hidden('group', 'new')],
      })
    }
    sections.push({ kind: 'form', title: 'Change', submit: 'Save', path: '/training/change', placement: 'action', keepTyped: true, fields: [hidden('trainingId', trainingId), hidden('revision', String(t.revision)), hidden('wasFinish', t.finish), hidden('wasDays', String(t.days)), ...trainingFields(t)] })
    sections.push({ kind: 'form', title: 'Close', note: 'Open entries are cancelled. Finished ones stay.', submit: 'Close', path: '/training/close', placement: 'action', fields: [hidden('trainingId', trainingId), { name: 'reason', label: 'Reason', hint: 'At least 5 characters' }] })
    return sections
  },
}

const record: PluginPage = {
  path: '/training/record',
  title: 'Record as done',
  roles: [...ADMIN],
  async load(actor, req) {
    const trainingId = requiredParam(req, 'trainingId')
    const asked = Number(param(req, 'from') ?? 0)
    const from = Number.isInteger(asked) && asked > 0 ? asked : 0
    const { rows, total } = await openEntries(actor, trainingId, from, GRID)
    const day = await withTenant(tenantOf(actor), todayOf)
    return { trainingId, from, total, day, openRows: rows.map((r) => ({ enrolmentId: r.enrolmentId, done: '', name: r.name, department: r.department })) }
  },
  sections(data) {
    const trainingId = data.trainingId as string
    const total = data.total as number
    const sections: PluginSection[] = [{ kind: 'links', links: [{ label: 'The register', href: `${BASE}/register?trainingId=${trainingId}` }] }]
    if (total > GRID) {
      sections.push({
        kind: 'links',
        title: 'People',
        links: Array.from({ length: Math.ceil(total / GRID) }, (_, i) => ({ label: `${i * GRID + 1} to ${Math.min((i + 1) * GRID, total)}`, href: `${BASE}/record?trainingId=${trainingId}&from=${i * GRID}`, active: data.from === i * GRID })),
      })
    }
    if ((data.openRows as unknown[]).length === 0) return [...sections, { kind: 'note', text: 'Nobody has this training open.' }]
    return [...sections, {
      kind: 'form',
      submit: 'Record as done',
      path: '/training/record',
      placement: 'inline',
      keepTyped: true,
      fields: [
        hidden('trainingId', trainingId),
        { name: 'completedOn', label: 'Done on', kind: 'date', value: data.day as string },
        { name: 'note', label: 'Note', optional: true, hint: 'For example who held it. Seen by the person.' },
        {
          name: 'rows',
          label: 'People',
          kind: 'lines',
          fixed: true,
          value: 'openRows',
          columns: [
            { name: 'enrolmentId', label: 'Entry', kind: 'hidden' },
            { name: 'done', label: 'Done', kind: 'checkbox', optional: true },
            { name: 'name', label: 'Name', readonly: true },
            { name: 'department', label: 'Department', readonly: true },
          ],
        },
      ],
    }]
  },
}

const single: PluginPage = {
  path: '/training/people',
  title: 'Choose single people',
  roles: [...ADMIN],
  async load(actor, req) {
    const trainingId = requiredParam(req, 'trainingId')
    const t = await manageView(actor, trainingId)
    const q = param(req, 'q') ?? ''
    return { trainingId, days: t.days, q, found: await searchPeople(actor, q) }
  },
  sections(data) {
    const trainingId = data.trainingId as string
    return [
      { kind: 'links', links: [{ label: 'The register', href: `${BASE}/register?trainingId=${trainingId}` }] },
      { kind: 'form', method: 'GET', path: '/training/people', submit: 'Search', fields: [hidden('trainingId', trainingId), { name: 'q', label: 'Name', optional: true, value: data.q as string }] },
      { kind: 'note', text: `Due in ${data.days as number} days from today.` },
      {
        kind: 'table',
        rows: 'found',
        empty: 'Nobody found.',
        pageSize: 100,
        bulk: [{ label: 'Assign', path: '/training/assign-people', idKey: 'id', fields: [hidden('trainingId', trainingId)] }],
        columns: [{ key: 'name', label: 'Name' }, { key: 'department', label: 'Department' }, { key: 'designation', label: 'Designation' }],
      },
    ]
  },
}

export const trainingPages: PluginPage[] = [myList, item, manage, registerView, record, single]
