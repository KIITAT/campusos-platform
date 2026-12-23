import * as z from 'zod'
import { specs } from '../routes'

export const paths: Record<string, Record<string, unknown>> = {}
for (const route of specs) {
  const path = '/api/v1/modules/meetings' + route.path
  paths[path] = { ...paths[path], [route.method.toLowerCase()]: {
    summary: route.summary, tags: ['Meetings'],
    ...(route.query ? { parameters: route.query.map((q) => ({ name: q.name, in: 'query', required: q.required === true, schema: { type: 'string', ...(q.format ? { format: q.format } : {}) } })) } : {}),
    ...(route.method === 'POST' ? { requestBody: { required: true, content: { 'application/json': { schema: route.body ?? z.looseObject({}) } } } } : {}),
    responses: {
      ...(route.raw && route.method === 'GET' ? { '303': { description: 'To the meeting provider, or back to the meeting page with a refusal code' } } : { '200': { description: 'OK' } }),
      '400': { description: 'Invalid fields' }, '403': { description: 'Not permitted' }, '404': { description: 'Not found' }, '409': { description: 'Not open' },
    },
  } }
}
