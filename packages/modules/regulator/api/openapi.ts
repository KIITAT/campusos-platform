import * as z from 'zod'
import { manifest } from '../manifest'
import {
  accountHeadSchema,
  deleteProgressionSchema,
  intakeSchema,
  postsSchema,
  programFactsSchema,
  progressionSchema,
  settingsSchema,
  staffFactsSchema,
  studentFactsSchema,
} from './schemas'

/** This module's fragment of the OpenAPI document; each cut adds its paths. */
export const base = manifest.apiBasePath

const errorRef = z.object({ error: z.string(), message: z.string() })
const forbidden = { description: 'Forbidden, or the module is not enabled', content: { 'application/json': { schema: errorRef } } }

export const post = (summary: string, schema: z.ZodType) => ({
  post: {
    summary,
    tags: ['regulator'],
    requestBody: { content: { 'application/json': { schema } } },
    responses: {
      '200': { description: 'Applied' },
      '403': forbidden,
      '404': { description: 'Not found in this institution', content: { 'application/json': { schema: errorRef } } },
      '409': { description: 'Refused: a missing code, a state that does not allow it, or a clash', content: { 'application/json': { schema: errorRef } } },
    },
  },
})

export const get = (summary: string, params: { name: string; required?: boolean; description: string }[] = []) => ({
  get: {
    summary,
    tags: ['regulator'],
    parameters: params.map((p) => ({ name: p.name, in: 'query', required: p.required ?? false, description: p.description, schema: { type: 'string' } })),
    responses: { '200': { description: 'OK' }, '403': forbidden },
  },
})

export const paths: Record<string, unknown> = {
  [`${base}/settings`]: { ...get('The codes the portals issued to the institution'), ...post('Save the AISHE, UDISE+, NIRF and NAD codes; absent fields stay', settingsSchema) },
  [`${base}/student-facts`]: {
    ...get("A student's statutory facts: the office, or the student their own (studentId)", [{ name: 'studentId', description: 'Omitted means the caller' }]),
    ...post("Save a student's statutory facts; fields absent from the body stay as they were", studentFactsSchema),
  },
  [`${base}/student-facts/list`]: get('Students and whether their facts are recorded (q: name or exact roll number)', [{ name: 'q', description: 'Name part or exact roll number' }]),
  [`${base}/staff-facts`]: {
    ...get("A staff member's statutory facts (needs Human Resources)", [{ name: 'staffId', required: true, description: 'The HR staff id' }]),
    ...post("Save a staff member's statutory facts", staffFactsSchema),
  },
  [`${base}/programmes`]: get('Programmes with how each is named on the returns, and its sanctioned intakes'),
  [`${base}/program-facts`]: post('Save how a programme is named on the returns (AISHE level, NIRF type, UDISE+ grade)', programFactsSchema),
  [`${base}/intakes`]: post('Save the seats sanctioned for a programme in an academic year', intakeSchema),
  [`${base}/posts`]: post('Save the sanctioned teaching posts for an academic year', postsSchema),
  [`${base}/progressions`]: post('Record higher studies or a qualifying examination for a student', progressionSchema),
  [`${base}/progressions/delete`]: post('Remove a recorded progression', deleteProgressionSchema),
  [`${base}/account-heads`]: post('Map a finance account to a NIRF expenditure head, or clear it', accountHeadSchema),
}
