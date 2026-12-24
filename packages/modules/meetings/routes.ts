import * as z from 'zod'
import { jsonBody, type PluginRoute } from '@campusos/module-framework'
import * as api from './api'

export interface RouteSpec extends PluginRoute { summary: string; body?: z.ZodType; query?: { name: string; format?: string; required?: boolean }[] }
const param = (request: Request, name: string) => new URL(request.url).searchParams.get(name) ?? ''

/** Nothing keeps this answer, and the provider is not told where the reader came from. */
const KEY = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' }

/**
 * Join on the web is a plain link (decision 2780): a form cannot leave the site. A refusal goes back to the
 * meeting page with a code; the page holds the words.
 */
async function joinRedirect(actor: api.Actor, request: Request): Promise<Response> {
  const id = param(request, 'id')
  try {
    const { url } = await api.joinMeeting(actor, { meetingId: id })
    return new Response(null, { status: 303, headers: { ...KEY, location: url } })
  } catch (e) {
    // A role that may not join at all is refused as on every other route.
    if (!(e instanceof api.MeetingError) || e.code === 'forbidden') throw e
    return new Response(null, { status: 303, headers: { ...KEY, location: `/m/meetings/meeting?id=${encodeURIComponent(id)}&refused=${e.code}` } })
  }
}

export const specs: RouteSpec[] = [
  { method: 'GET', path: '/meetings', summary: 'Meetings the caller hosts or is invited to', query: [{ name: 'past' }, { name: 'from', format: 'date' }, { name: 'after', format: 'uuid' }, { name: 'afterStart', format: 'date-time' }], handler: (actor, request) => api.listMeetings(actor, { past: param(request, 'past') === '1', from: param(request, 'from'), after: param(request, 'after'), afterStart: param(request, 'afterStart') }) },
  { method: 'GET', path: '/meeting', summary: 'One meeting, without its link', query: [{ name: 'id', format: 'uuid', required: true }], handler: (actor, request) => api.meetingView(actor, param(request, 'id')) },
  { method: 'POST', path: '/meetings', summary: 'Create a meeting with a link from Zoom, Google Meet or Teams', body: api.createSchema, handler: async (actor, request) => api.createMeeting(actor, await jsonBody(request)) },
  { method: 'POST', path: '/meetings/update', summary: 'Change a meeting or replace its link', body: api.updateSchema, handler: async (actor, request) => api.updateMeeting(actor, await jsonBody(request)) },
  { method: 'POST', path: '/meetings/cancel', summary: 'Cancel a meeting and remove its link', body: api.meetingIdSchema, handler: async (actor, request) => api.cancelMeeting(actor, await jsonBody(request)) },
  { method: 'GET', path: '/student-choices', summary: 'Find a student the caller teaches, to invite the parents', lookup: 'picker', query: [{ name: 'q', required: true }], handler: (actor, request) => api.studentChoices(actor, request) },
  { method: 'POST', path: '/invite', summary: 'Invite more colleagues, a class or parents', body: api.inviteSchema, handler: async (actor, request) => api.invite(actor, await jsonBody(request)) },
  { method: 'POST', path: '/uninvite', summary: 'Remove an invitation', body: api.uninviteSchema, handler: async (actor, request) => api.uninvite(actor, await jsonBody(request)) },
  { method: 'GET', path: '/join', summary: 'Join: redirect to the meeting provider', raw: true, query: [{ name: 'id', format: 'uuid', required: true }], handler: joinRedirect },
  { method: 'POST', path: '/join', summary: 'Join: the address of the meeting, for the app', body: api.meetingIdSchema, handler: async (actor, request) => api.joinMeeting(actor, await jsonBody(request)) },
  { method: 'GET', path: '/settings', summary: 'The time zone meetings are shown in', handler: (actor) => api.getSettings(actor) },
  { method: 'POST', path: '/settings', summary: 'Choose the time zone', body: api.settingsSchema, handler: async (actor, request) => api.setSettings(actor, await jsonBody(request)) },
]
export const routes: PluginRoute[] = specs
