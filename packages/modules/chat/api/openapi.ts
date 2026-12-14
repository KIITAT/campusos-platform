import * as z from 'zod'
import { specs } from '../routes'

export const paths: Record<string, Record<string, unknown>> = {}
for (const route of specs) {
  const path = '/api/v1/modules/chat' + route.path
  paths[path] = { ...paths[path], [route.method.toLowerCase()]: {
    summary: route.summary, tags: ['Chat'],
    ...(route.query ? { parameters: route.query.map(q => ({ name: q.name, in: 'query', required: q.required === true, schema: { type: 'string', ...(q.format ? { format: q.format } : {}) } })) } : {}),
    ...(route.method === 'POST' ? { requestBody: { required: true, content: { 'application/json': { schema: route.body ?? z.looseObject({}) } } } } : {}),
    responses: {
      '200': { description: 'OK' },
      '400': { description: 'Invalid fields' }, '403': { description: 'Not permitted' }, '404': { description: 'Not found' }, '409': { description: 'Conversation closed' },
    },
  } }
}
