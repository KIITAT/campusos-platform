import * as z from 'zod'
import { manifest } from '../manifest'
import {
  accountHeadSchema,
  buildBatchSchema,
  batchRefSchema,
  closeBatchSchema,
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
  [`${base}/nad/batches`]: {
    ...get('Every NAD batch built, newest first, without its file'),
    ...post('Build a NAD marksheet (with ABC credits) or certificate file for what changed since the last upload; trial: true builds a TRIAL file that can only be discarded', buildBatchSchema),
  },
  [`${base}/nad/batches/discard`]: post('Discard a built batch; nothing about what NAD holds changes', batchRefSchema),
  [`${base}/nad/batches/uploaded`]: post('Say the file was uploaded on the NAD portal: each row becomes what NAD holds', batchRefSchema),
  [`${base}/nad/batches/close`]: post('Close an uploaded batch without a NAD status file, with a reason of 10 to 300 characters', closeBatchSchema),
  [`${base}/nad/batches/file`]: get('The NAD CSV exactly as built (audited)', [{ name: 'batchId', required: true, description: 'The batch id' }]),
  [`${base}/nad/batches/blocked`]: get('The students left out of a batch, each with the first reason', [{ name: 'batchId', required: true, description: 'The batch id' }]),
  [`${base}/returns/aishe`]: get('AISHE DCF-1 tables for a survey year (administrator)', [{ name: 'surveyYear', required: true, description: 'The year the survey starts in, like 2024 for 2024-25' }, { name: 'asOn', description: 'Reference date, default 30 September' }]),
  [`${base}/returns/aishe/csv`]: get('One AISHE table as CSV (audited)', [{ name: 'surveyYear', required: true, description: 'Survey year' }, { name: 'asOn', description: 'Reference date' }, { name: 'table', required: true, description: 'The table id' }]),
  [`${base}/returns/nirf`]: get('NIRF data capture tables for a ranking year (administrator)', [{ name: 'rankingYear', required: true, description: 'The ranking year, like 2026' }]),
  [`${base}/returns/nirf/csv`]: get('One NIRF table as CSV (audited)', [{ name: 'rankingYear', required: true, description: 'Ranking year' }, { name: 'table', required: true, description: 'The table id' }]),
  [`${base}/returns/udise`]: get('UDISE+ student profile and teachers for an academic year (administrator)', [{ name: 'academicYear', required: true, description: 'The year the session starts in' }]),
  [`${base}/returns/udise/csv`]: get('One UDISE+ table as CSV (audited)', [{ name: 'academicYear', required: true, description: 'Session start year' }, { name: 'table', required: true, description: 'The table id' }]),
  [`${base}/returns/naac`]: get('NAAC RAF 2020 metric tables for five years (administrator)', [{ name: 'lastYear', required: true, description: 'The last academic year of the five, by the year it starts in' }]),
  [`${base}/returns/naac/csv`]: get('One NAAC metric table as CSV (audited)', [{ name: 'lastYear', required: true, description: 'Last academic year' }, { name: 'table', required: true, description: 'The metric number, or gaps' }]),
  [`${base}/account-heads`]: post('Map a finance account to a NIRF expenditure head, or clear it', accountHeadSchema),
}
