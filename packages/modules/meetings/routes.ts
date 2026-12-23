import * as z from 'zod'
import { jsonBody, type PluginRoute } from '@campusos/module-framework'
import * as api from './api'

export interface RouteSpec extends PluginRoute { summary: string; body?: z.ZodType; query?: { name: string; format?: string; required?: boolean }[] }
const param = (request: Request, name: string) => new URL(request.url).searchParams.get(name) ?? ''

export const specs: RouteSpec[] = [
  { method: 'GET', path: '/meetings', summary: 'Meetings the caller hosts or is invited to', handler: (actor) => api.listMeetings(actor) },
  { method: 'GET', path: '/meeting', summary: 'One meeting, without its link', query: [{ name: 'id', format: 'uuid', required: true }], handler: (actor, request) => api.meetingView(actor, param(request, 'id')) },
  { method: 'POST', path: '/meetings', summary: 'Create a meeting with a link from Zoom, Google Meet or Teams', body: api.createSchema, handler: async (actor, request) => api.createMeeting(actor, await jsonBody(request)) },
  { method: 'POST', path: '/meetings/update', summary: 'Change a meeting or replace its link', body: api.updateSchema, handler: async (actor, request) => api.updateMeeting(actor, await jsonBody(request)) },
  { method: 'POST', path: '/meetings/cancel', summary: 'Cancel a meeting and remove its link', body: api.meetingIdSchema, handler: async (actor, request) => api.cancelMeeting(actor, await jsonBody(request)) },
  { method: 'POST', path: '/invite', summary: 'Invite more colleagues', body: api.inviteSchema, handler: async (actor, request) => api.invite(actor, await jsonBody(request)) },
  { method: 'POST', path: '/uninvite', summary: 'Remove an invitation', body: api.uninviteSchema, handler: async (actor, request) => api.uninvite(actor, await jsonBody(request)) },
  { method: 'GET', path: '/settings', summary: 'The time zone meetings are shown in', handler: (actor) => api.getSettings(actor) },
  { method: 'POST', path: '/settings', summary: 'Choose the time zone', body: api.settingsSchema, handler: async (actor, request) => api.setSettings(actor, await jsonBody(request)) },
]
export const routes: PluginRoute[] = specs
