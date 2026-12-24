import type { PluginActor, PluginField, PluginPage, PluginSection } from '@campusos/module-framework'
import { ADMIN, COMING_LIMIT, MEMBERS, MESSAGES, MeetingError, PAST_LIMIT, STAFF, formState, listMeetings, meetingView, sectionChoices, settingsChoices, type MeetingRow, type MeetingView } from './api'

const API = '/api/v1/modules/meetings'
const NOT_HERE = 'In the Pixan phone app, Join needs the newest version. Until then open Pixan in your phone’s browser.'
const childNotice = (provider: string) => `This meeting takes place in ${provider}, outside Pixan. ${provider} sees your name, picture and voice under your organisation’s agreement with it. Ask the organiser whether it is recorded. Under 18: join only with a parent’s or guardian’s knowledge.`
/** The sentence about children is for an institution that has classes or parents to invite. */
const creatorNotice = (children: boolean) => `Keep the waiting room on.${children ? ' Do not record children unless your organisation has told the parents and has a rule for it.' : ''} Never use a personal room.`
const LINK_HINT = 'Make the meeting in Zoom, Google Meet or Teams and paste the invitation link. Do not use your personal room.'
const EMAILS: PluginField = { name: 'emails', label: 'Colleagues', kind: 'textarea', hint: 'E-mail addresses, one on each line.', optional: true }
const ALL_STAFF: PluginField = { name: 'allStaff', label: 'Invite all staff', kind: 'checkbox', optional: true }

/** The class and parent fields: for those who have a class to invite, and only with what is installed. */
function familyFields(o: { classes: boolean; parents: boolean; picker: boolean }): PluginField[] {
  const fields: PluginField[] = []
  if (o.classes) {
    fields.push({ name: 'sectionId', label: 'Class', kind: 'select', options: 'sectionOptions', optional: true }, { name: 'students', label: 'Students', kind: 'checkbox', optional: true })
    if (o.parents) fields.push({ name: 'parents', label: 'Parents of this class', kind: 'checkbox', optional: true })
  }
  if (o.parents && o.picker) fields.push({ name: 'studentId', label: 'Parents of one student', hint: 'Search by roll number, registration number or name.', lookup: { path: '/student-choices' }, optional: true })
  return fields
}
type Offered = { classes: boolean; parents: boolean; picker: boolean }
/** The select's choices, with none chosen first. */
async function offered(actor: PluginActor, state: { staff: boolean; parents: boolean; picker: boolean }) {
  const sections = state.staff ? await sectionChoices(actor) : []
  return { classes: sections.length > 0, sectionOptions: [{ value: '', label: 'No class' }, ...sections], parents: state.parents, picker: state.picker }
}

/** A refusal is the page's content; any other error goes up. */
async function orRefusal<T>(read: () => Promise<T>): Promise<T | { refusal: string }> {
  try {
    return await read()
  } catch (e) {
    if (e instanceof MeetingError) return { refusal: e.message }
    throw e
  }
}
const note = (text: string, tone: 'info' | 'warn' = 'info'): PluginSection => ({ kind: 'note', tone, text })

/** The fixed words for a `refused` code in the page's address; anything else is shown as nothing. */
const refusedText = (code: string | null) => (code && Object.hasOwn(MESSAGES, code) ? MESSAGES[code as keyof typeof MESSAGES][1] : null)

const cancelForm = (id: PluginField): PluginSection =>
  ({ kind: 'form', title: 'Cancel', submit: 'Cancel this meeting', path: '/meetings/cancel', placement: 'inline', note: 'The link is removed and the invited are told.', fields: [id] })

function meetingSections(m: MeetingView, admin: boolean, families: Offered): PluginSection[] {
  const sections: PluginSection[] = [
    { kind: 'figures', title: m.title, figures: [
      { label: 'When', value: `${m.when} to ${m.until}`, hint: m.zone },
      { label: 'Organiser', value: m.host },
      { label: 'On', value: m.provider },
    ] },
  ]
  if (m.note) sections.push({ kind: 'prose', title: 'Note', text: m.note })
  if (m.status === 'cancelled') sections.push(note(MESSAGES.meeting_cancelled[1], 'warn'))
  else if (m.canJoin) sections.push({ kind: 'shortcuts', items: [{ label: `Join on ${m.provider}`, href: `${API}/join?id=${m.id}` }] })
  else sections.push(note(MESSAGES.meeting_not_open[1]))
  sections.push(note(`Anyone who has the link can try to use it. Keep the waiting room on in ${m.provider} and let in only people you know.`), note(NOT_HERE))
  if (m.safeguarded) sections.push(note(childNotice(m.provider), 'warn'))
  // The invitations are there for whoever may change the meeting.
  if (!m.invites) return sections
  if (m.status === 'scheduled' && !m.ended && m.cancelOnly) {
    const id: PluginField = { name: 'meetingId', label: 'Meeting', kind: 'hidden', value: m.id }
    sections.push(
      note(MESSAGES.cancel_only[1], 'warn'),
      { kind: 'form', title: 'Change the meeting', submit: 'Save changes', path: '/meetings/update', placement: 'inline', note: 'Leave a field empty to keep it.', fields: [
        id,
        { name: 'title', label: 'Title', value: m.title, optional: true },
        { name: 'note', label: 'Note', kind: 'textarea', value: m.note ?? '', optional: true },
      ] },
      cancelForm(id),
    )
  } else if (m.status === 'scheduled' && !m.ended) {
    const id: PluginField = { name: 'meetingId', label: 'Meeting', kind: 'hidden', value: m.id }
    sections.push(
      { kind: 'form', title: 'Change the meeting', submit: 'Save changes', path: '/meetings/update', placement: 'inline', note: 'Leave a field empty to keep it.', fields: [
        id,
        { name: 'title', label: 'Title', value: m.title, optional: true },
        { name: 'startsAt', label: 'Starts', kind: 'datetime', optional: true },
        { name: 'endsAt', label: 'Ends', kind: 'datetime', optional: true },
        { name: 'note', label: 'Note', kind: 'textarea', value: m.note ?? '', optional: true },
      ] },
      { kind: 'form', title: 'Replace the link', submit: 'Replace the link', path: '/meetings/update', placement: 'inline', note: `${m.provider} link set.`, fields: [id, { name: 'link', label: 'New link', hint: LINK_HINT }] },
      { kind: 'form', title: 'Invite more', submit: 'Invite', path: '/invite', placement: 'inline', note: creatorNotice(m.safeguarded || families.classes || families.parents), fields: [id, EMAILS, ...(admin ? [ALL_STAFF] : []), ...familyFields(families)] },
    )
    if (m.invites.length > 0) {
      sections.push({ kind: 'form', title: 'Remove an invitation', submit: 'Remove', path: '/uninvite', placement: 'inline', fields: [
        { name: 'inviteId', label: 'Invited', kind: 'select', options: 'inviteOptions' },
      ] })
    }
    sections.push(cancelForm(id))
  }
  sections.push(
    { kind: 'table', title: 'Invited', rows: 'invites', empty: 'Nobody is invited.', columns: [{ key: 'who', label: 'Who' }] },
    { kind: 'table', title: 'Opened the link', rows: 'opens', empty: m.windowOver ? 'Nobody is recorded. These records are kept 90 days.' : 'Nobody has pressed Join yet.', note: 'This shows who pressed Join here. It does not show who was in the meeting.',
      columns: [{ key: 'name', label: 'Name' }, { key: 'first', label: 'First time' }, { key: 'times', label: 'Times' }] },
  )
  return sections
}

export const pages: PluginPage[] = [
  {
    path: '/', title: 'Meetings', menu: 'Meetings', roles: [...MEMBERS],
    load: async (actor: PluginActor, request: Request) => {
      const params = new URL(request.url).searchParams
      const asked = (past: boolean) => ({ past, from: params.get(past ? 'pastFrom' : 'from'), after: params.get(past ? 'pastAfter' : 'after') })
      return orRefusal(async () => {
        const state = await formState(actor)
        const shown = (rows: MeetingRow[]) => rows.map((m) => ({ ...m, status: m.status === 'cancelled' ? 'Cancelled' : 'Scheduled' }))
        return {
          meetings: shown(await listMeetings(actor, asked(false))), past: shown(await listMeetings(actor, asked(true))),
          from: asked(false).from ?? '', pastFrom: asked(true).from ?? '',
          staff: state.staff, admin: state.admin, hasZone: state.hasZone, ...(await offered(actor, state)),
        }
      })
    },
    sections: (data) => {
      if (typeof data.refusal === 'string') return [note(data.refusal, 'warn')]
      const columns = [
        { key: 'when', label: 'When' }, { key: 'title', label: 'Title', href: '/m/meetings/meeting?id={id}' }, { key: 'host', label: 'With' },
        { key: 'provider', label: 'On' }, { key: 'status', label: 'Status' },
      ]
      const sections: PluginSection[] = [
        { kind: 'table', title: 'Meetings', rows: 'meetings', empty: 'No meetings. You see one here when somebody invites you.', fixedOrder: true, columns },
        ...((data.past as unknown[]).length > 0 ? [{ kind: 'table', title: 'Past meetings', rows: 'past', empty: '', fixedOrder: true, columns } satisfies PluginSection] : []),
      ]
      // A full list may have more behind it.
      const more = (rows: unknown, limit: number, param: string, label: string) => {
        const list = rows as { id: string }[]
        return list.length === limit ? [{ label, href: `/m/meetings?${param}=${list.at(-1)!.id}` }] : []
      }
      const links = [...more(data.meetings, COMING_LIMIT, 'after', 'Later meetings'), ...more(data.past, PAST_LIMIT, 'pastAfter', 'Earlier meetings')]
      if (links.length > 0) sections.push({ kind: 'links', links })
      if (!data.staff) return sections
      if (!data.hasZone) {
        sections.unshift(note(MESSAGES.time_zone_missing[1], 'warn'))
        if (data.admin) sections.push({ kind: 'shortcuts', items: [{ label: 'Choose the time zone', href: '/m/meetings/settings' }] })
        return sections
      }
      sections.push({ kind: 'form', title: 'Look from a date', submit: 'Show', method: 'GET', path: '/', placement: 'inline', fields: [
        { name: 'from', label: 'Coming meetings from', kind: 'date', value: String(data.from), optional: true },
        { name: 'pastFrom', label: 'Past meetings up to', kind: 'date', value: String(data.pastFrom), optional: true },
      ] })
      const families = data as unknown as Offered
      sections.push({ kind: 'form', title: 'New meeting', submit: 'Create', path: '/meetings', placement: 'action', roles: [...STAFF], note: creatorNotice(families.classes || families.parents), fields: [
        { name: 'title', label: 'Title' },
        { name: 'startsAt', label: 'Starts', kind: 'datetime' },
        { name: 'endsAt', label: 'Ends', kind: 'datetime' },
        { name: 'link', label: 'Meeting link', hint: LINK_HINT },
        EMAILS,
        ...(data.admin ? [ALL_STAFF] : []),
        ...familyFields(families),
        { name: 'note', label: 'Note', kind: 'textarea', optional: true },
      ] })
      return sections
    },
  },
  {
    path: '/meeting', title: 'Meeting', roles: [...MEMBERS],
    load: async (actor: PluginActor, request: Request) => {
      const params = new URL(request.url).searchParams
      const refused = refusedText(params.get('refused'))
      const found = await orRefusal(async () => ({ meeting: await meetingView(actor, params.get('id') ?? ''), ...(await formState(actor)) }))
      if ('refusal' in found) return { ...found, refused }
      const { meeting, admin } = found
      return { meeting, admin, refused, ...(meeting.invites ? await offered(actor, found) : {}), invites: meeting.invites ?? [], opens: meeting.opens ?? [], inviteOptions: (meeting.invites ?? []).map((i) => ({ value: i.id, label: i.who })) }
    },
    sections: (data) => {
      const refused = typeof data.refused === 'string' ? data.refused : null
      if (typeof data.refusal === 'string') return [note(data.refusal, 'warn'), ...(refused && refused !== data.refusal ? [note(refused, 'warn')] : [])]
      return [...(refused ? [note(refused, 'warn')] : []), ...meetingSections(data.meeting as MeetingView, data.admin === true, data as unknown as Offered)]
    },
  },
  {
    path: '/settings', title: 'Meeting settings', menu: 'Settings', roles: [...ADMIN],
    load: async (actor: PluginActor) => orRefusal(() => settingsChoices(actor)),
    sections: (data) => {
      if (typeof data.refusal === 'string') return [note(data.refusal, 'warn')]
      return [
        { kind: 'form', title: 'Time zone', submit: 'Save', path: '/settings', placement: 'inline', roles: [...ADMIN], note: 'Meeting times are entered and shown in this zone.', fields: [
          { name: 'timeZone', label: 'Time zone', kind: 'select', options: 'zones', value: String(data.timeZone ?? '') },
        ] },
      ]
    },
  },
]
