import { jsonBody, param, requiredParam, type PluginRoute } from '@campusos/module-framework'
import { optionalParam, returnRoutes, yearParam } from './returns-routes'
import {
  aisheReturn,
  batchBlocked,
  nirfReturn,
  udiseReturn,
  naacReturn,
  batchFile,
  buildBatch,
  closeBatch,
  discardBatch,
  listBatches,
  markUploaded,
  deleteProgression,
  getSettings,
  listProgrammes,
  listStudentFacts,
  recordProgression,
  saveAccountHead,
  saveIntake,
  savePosts,
  saveProgramFacts,
  saveSettings,
  saveStaffFacts,
  saveStudentFacts,
  staffFacts,
  studentFacts,
  type Actor,
} from './api'

const post = (path: string, fn: (a: Actor, body: unknown) => Promise<unknown>): PluginRoute => ({
  method: 'POST',
  path,
  handler: async (a, req) => fn(a as Actor, await jsonBody(req)),
})

/** Bytes, not JSON: the NAD file exactly as built. */
const file: PluginRoute = {
  method: 'GET',
  path: '/nad/batches/file',
  raw: true,
  handler: async (a, req) => {
    const out = await batchFile(a as Actor, requiredParam(req, 'batchId'))
    return new Response(out.bytes as unknown as BodyInit, {
      headers: { 'content-type': out.type, 'content-disposition': `attachment; filename="${out.fileName}"`, 'cache-control': 'no-store' },
    })
  },
}

export const routes: PluginRoute[] = [
  { method: 'GET', path: '/settings', handler: (a) => getSettings(a as Actor) },
  post('/settings', saveSettings),
  { method: 'GET', path: '/student-facts', handler: (a, req) => studentFacts(a as Actor, param(req, 'studentId') ?? (a as Actor).id) },
  post('/student-facts', saveStudentFacts),
  { method: 'GET', path: '/student-facts/list', handler: (a, req) => listStudentFacts(a as Actor, param(req, 'q')) },
  { method: 'GET', path: '/staff-facts', handler: (a, req) => staffFacts(a as Actor, requiredParam(req, 'staffId')) },
  post('/staff-facts', saveStaffFacts),
  { method: 'GET', path: '/programmes', handler: (a) => listProgrammes(a as Actor) },
  post('/program-facts', saveProgramFacts),
  post('/intakes', saveIntake),
  post('/posts', savePosts),
  post('/progressions', recordProgression),
  post('/progressions/delete', deleteProgression),
  post('/account-heads', saveAccountHead),
  post('/nad/batches', buildBatch),
  post('/nad/batches/discard', discardBatch),
  post('/nad/batches/uploaded', markUploaded),
  post('/nad/batches/close', closeBatch),
  { method: 'GET', path: '/nad/batches', handler: (a) => listBatches(a as Actor) },
  file,
  ...returnRoutes([
    { name: 'aishe', build: (a, req) => { const surveyYear = yearParam(req, 'surveyYear'); const asOn = optionalParam(req, 'asOn'); return { year: surveyYear, asOn, run: () => aisheReturn(a, { surveyYear, asOn }) } } },
    { name: 'nirf', build: (a, req) => { const rankingYear = yearParam(req, 'rankingYear'); return { year: rankingYear, run: () => nirfReturn(a, { rankingYear }) } } },
    { name: 'udise', build: (a, req) => { const academicYear = yearParam(req, 'academicYear'); return { year: academicYear, run: () => udiseReturn(a, { academicYear }) } } },
    { name: 'naac', build: (a, req) => { const lastYear = yearParam(req, 'lastYear'); return { year: lastYear, run: () => naacReturn(a, { lastYear }) } } },
  ]),
  { method: 'GET', path: '/nad/batches/blocked', handler: (a, req) => batchBlocked(a as Actor, requiredParam(req, 'batchId')) },
]
