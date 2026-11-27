import * as z from 'zod'
import { specs } from '../routes'

export const paths: Record<string, Record<string, unknown>> = {}
for (const route of specs) {
  const path = '/api/v1/modules/pos' + route.path
  paths[path] = { ...paths[path], [route.method.toLowerCase()]: {
    summary: route.summary, tags: ['Restaurant POS'],
    ...(route.query?.length ? { parameters: route.query.map((q) => ({ name: q.name, in: 'query', required: false, schema: { type: 'string', ...(q.format ? { format: q.format } : {}) } })) } : {}),
    ...(route.method === 'POST' ? { requestBody: { required: true, content: { 'application/json': { schema: route.body ?? z.looseObject({}) } } } } : {}),
    responses: {
      '200': { description: 'OK' }, '400': { description: 'Invalid fields' }, '403': { description: 'Not permitted' }, '404': { description: 'No such record' }, '409': { description: 'Not possible in the current state' },
    },
  } }
}
