import * as z from 'zod'
import { jsonBody, type PluginRoute } from '@campusos/module-framework'
import * as api from './api'

export interface RouteSpec extends PluginRoute {
  summary: string
  body?: z.ZodType
}

export const specs: RouteSpec[] = [
  { method: 'GET', path: '/inbox', summary: 'Approvals waiting for this person', handler: (actor) => api.inbox(actor) },
  { method: 'POST', path: '/decide', summary: 'Approve or refuse one step of a request', body: api.decideSchema, handler: async (actor, request) => api.decide(actor, await jsonBody(request)) },
  { method: 'GET', path: '/rules', summary: 'Approval rules, document types and approver groups', handler: (actor) => api.rules(actor) },
  { method: 'POST', path: '/rules', summary: 'Set the approval rule for a document type and amount', body: api.ruleSchema, handler: async (actor, request) => api.setRule(actor, await jsonBody(request)) },
  { method: 'POST', path: '/rules/remove', summary: 'Remove an approval rule', body: api.removeRuleSchema, handler: async (actor, request) => api.removeRule(actor, await jsonBody(request)) },
  { method: 'GET', path: '/delegations', summary: 'Delegations given and received', handler: (actor) => api.delegations(actor) },
  { method: 'POST', path: '/delegations', summary: 'Hand approvals to a colleague for a time', body: api.delegateSchema, handler: async (actor, request) => api.delegate(actor, await jsonBody(request)) },
  { method: 'POST', path: '/delegations/revoke', summary: 'Take a delegation back', body: api.revokeSchema, handler: async (actor, request) => api.revokeDelegation(actor, await jsonBody(request)) },
]

export const routes: PluginRoute[] = specs
