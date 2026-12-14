import * as z from 'zod'
import { jsonBody, type PluginRoute } from '@campusos/module-framework'
import * as api from './api'

export interface RouteSpec extends PluginRoute { summary: string; body?: z.ZodType; query?: { name: string; format?: string; required?: boolean }[] }
/** The query string as a plain object; each operation validates it with its own schema. */
const query = (request: Request) => Object.fromEntries(new URL(request.url).searchParams)
const body = async (request: Request) => jsonBody(request)

export const specs: RouteSpec[] = [
  { method: 'GET', path: '/conversations', summary: "List the caller's conversations with unread counts", handler: (actor) => api.listConversations(actor) },
  { method: 'POST', path: '/conversations', summary: 'Open a channel, direct message, group or parent conversation', body: api.createSchema, handler: async (actor, request) => api.createConversation(actor, await body(request)) },
  { method: 'POST', path: '/conversation/update', summary: 'Rename, set the topic of, or archive a conversation', body: api.updateSchema, handler: async (actor, request) => api.updateConversation(actor, await body(request)) },
  { method: 'GET', path: '/channels', summary: 'Browse public channels', query: [{ name: 'q' }], handler: (actor, request) => api.browseChannels(actor, query(request)) },
  { method: 'POST', path: '/channels/join', summary: 'Join a public channel', body: api.conversationIdSchema, handler: async (actor, request) => api.joinChannel(actor, await body(request)) },
  { method: 'POST', path: '/leave', summary: 'Leave a channel or group', body: api.conversationIdSchema, handler: async (actor, request) => api.leave(actor, await body(request)) },
  { method: 'POST', path: '/members/add', summary: 'Add staff to a private channel or group', body: api.membersSchema, handler: async (actor, request) => api.addMembers(actor, await body(request)) },
  { method: 'POST', path: '/members/remove', summary: 'Remove a member from a channel or group', body: api.memberSchema, handler: async (actor, request) => api.removeMember(actor, await body(request)) },
  { method: 'GET', path: '/contacts', summary: "A parent's child teachers, or the verified parents of a student a teacher teaches", query: [{ name: 'studentId' }], handler: (actor, request) => api.contacts(actor, query(request)) },
  { method: 'GET', path: '/student-choices', summary: 'Find a student the caller teaches, for the parent conversation picker', lookup: 'picker', query: [{ name: 'q', required: true }], handler: (actor, request) => api.studentChoices(actor, request) },
  { method: 'GET', path: '/messages', summary: 'Page through a conversation or a thread', query: [{ name: 'conversationId', format: 'uuid', required: true }, { name: 'threadRootId', format: 'uuid' }, { name: 'after' }, { name: 'before' }, { name: 'limit' }], handler: (actor, request) => api.listMessages(actor, query(request)) },
  { method: 'GET', path: '/attachment', summary: 'Download a file attached to a message', query: [{ name: 'id', format: 'uuid', required: true }], handler: (actor, request) => api.downloadAttachment(actor, query(request)) },
  { method: 'POST', path: '/messages', summary: 'Send a message, with up to four files', body: api.sendSchema, handler: async (actor, request) => api.sendMessage(actor, await body(request)) },
  { method: 'POST', path: '/messages/edit', summary: 'Edit your message within 24 hours', body: api.editSchema, handler: async (actor, request) => api.editMessage(actor, await body(request)) },
  { method: 'POST', path: '/messages/delete', summary: 'Delete a message', body: api.messageIdSchema, handler: async (actor, request) => api.deleteMessage(actor, await body(request)) },
  { method: 'POST', path: '/read', summary: 'Mark a conversation read up to a message number', body: api.readSchema, handler: async (actor, request) => api.markRead(actor, await body(request)) },
  { method: 'GET', path: '/settings', summary: 'How long chat messages are kept', handler: (actor) => api.getSettings(actor) },
  { method: 'POST', path: '/settings', summary: 'Set how long chat messages are kept', body: api.settingsSchema, handler: async (actor, request) => api.setSettings(actor, await body(request)) },
  { method: 'GET', path: '/review', summary: 'Safeguarded conversations, for review', query: [{ name: 'page' }], handler: (actor, request) => api.reviewList(actor, query(request)) },
  { method: 'GET', path: '/review/messages', summary: 'Read a safeguarded conversation (logged)', query: [{ name: 'conversation', format: 'uuid', required: true }, { name: 'before' }], handler: (actor, request) => api.reviewMessages(actor, query(request)) },
  { method: 'GET', path: '/export.csv', summary: 'Export a safeguarded conversation as CSV (logged)', query: [{ name: 'conversation', format: 'uuid', required: true }], handler: (actor, request) => api.exportConversation(actor, query(request)) },
  { method: 'GET', path: '/search', summary: 'Search messages in your conversations', query: [{ name: 'q', required: true }], handler: (actor, request) => api.searchMessages(actor, query(request)) },
]
export const routes: PluginRoute[] = specs
