import * as z from 'zod'
import { jsonBody, type PluginRoute } from '@campusos/module-framework'
import * as api from './api'

export interface RouteSpec extends PluginRoute { summary: string; body?: z.ZodType; query?: { name: string; format?: string; required?: boolean }[] }
const param = (request: Request, name: string) => new URL(request.url).searchParams.get(name) ?? ''

export const specs: RouteSpec[] = [
  { method: 'GET', path: '/meetings', summary: 'Meetings the caller hosts or is invited to', handler: (actor) => api.listMeetings(actor) },
  { method: 'GET', path: '/meeting', summary: 'One meeting, without its link', query: [{ name: 'id', format: 'uuid', required: true }], handler: (actor, request) => api.meetingView(actor, param(request, 'id')) },
  { method: 'POST', path: '/meetings', summary: 'Create a meeting with a link from Zoom, Google Meet or Teams', body: api.createSchema, handler: async (actor, request) => api.createMeeting(actor, await jsonBody(request)) },
  { method: 'GET', path: '/settings', summary: 'The time zone meetings are shown in', handler: (actor) => api.getSettings(actor) },
  { method: 'POST', path: '/settings', summary: 'Choose the time zone', body: api.settingsSchema, handler: async (actor, request) => api.setSettings(actor, await jsonBody(request)) },
]
export const routes: PluginRoute[] = specs
