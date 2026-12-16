import { jsonBody, param, requiredParam, type PluginRoute } from '@campusos/module-framework'
import {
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
]
