import { jsonBody, param, requiredParam, type PluginRoute } from '@campusos/module-framework'
import * as z from 'zod'
import { registerPage, addTraining, assign, assignPeople, cancelEnrolments, changeTraining, closeTraining, finishTraining, groupChoices, listTrainings, myTrainings, openTrainingLink, recordTraining, register, trainingView, addFile, classChoices, classPosts, createPost, openFile, removeFile, saveSpace, saveSwitches, settingsView, grantExtension, handIn, openLink, postView, returnWork, saveTicks, studentPosts, submissionView, updatePost, withdrawPost, type Actor } from './api'

const stateParam = z.enum(['open', 'overdue', 'done', 'cancelled', 'left']).optional()

const post = (path: string, fn: (a: Actor, body: unknown) => Promise<unknown>): PluginRoute => ({
  method: 'POST',
  path,
  handler: async (a, req) => fn(a, await jsonBody(req)),
})

export const routes: PluginRoute[] = [
  { method: 'GET', path: '/classes', handler: (a) => classChoices(a) },
  { method: 'GET', path: '/posts', handler: (a, req) => classPosts(a, requiredParam(req, 'target')) },
  post('/posts', createPost),
  post('/posts/update', updatePost),
  post('/posts/withdraw', withdrawPost),
  post('/ticks', saveTicks),
  post('/submissions', handIn),
  post('/submissions/return', returnWork),
  post('/extensions', grantExtension),
  { method: 'GET', path: '/submission', handler: (a, req) => submissionView(a, requiredParam(req, 'submissionId')) },
  { method: 'GET', path: '/me', handler: (a) => studentPosts(a, a.id) },
  { method: 'GET', path: '/post', handler: (a, req) => postView(a, requiredParam(req, 'postId'), param(req, 'studentId') || undefined) },
  { method: 'GET', path: '/link', raw: true, handler: (a, req) => openLink(a, requiredParam(req, 'postId')) },
  post('/files', addFile),
  post('/files/remove', removeFile),
  { method: 'GET', path: '/file', raw: true, handler: (a, req) => openFile(a, requiredParam(req, 'fileId')) },
  { method: 'GET', path: '/settings', handler: (a) => settingsView(a) },
  post('/settings', saveSwitches),
  post('/settings/space', saveSpace),
  { method: 'GET', path: '/training', handler: (a) => myTrainings(a) },
  post('/training/finish', finishTraining),
  { method: 'GET', path: '/training/one', handler: (a, req) => trainingView(a, requiredParam(req, 'trainingId')) },
  { method: 'GET', path: '/training/link', raw: true, handler: (a, req) => openTrainingLink(a, requiredParam(req, 'trainingId')) },
  { method: 'GET', path: '/training/groups', handler: (a) => groupChoices(a) },
  { method: 'GET', path: '/training/list', handler: (a) => listTrainings(a) },
  { method: 'GET', path: '/training/register', handler: (a, req) => register(a, requiredParam(req, 'trainingId'), stateParam.parse(param(req, 'state') || undefined), registerPage(req, '')) },
  post('/training/add', addTraining),
  post('/training/change', changeTraining),
  post('/training/close', closeTraining),
  post('/training/assign', assign),
  post('/training/assign-people', assignPeople),
  post('/training/record', recordTraining),
  post('/training/cancel', cancelEnrolments),
]
