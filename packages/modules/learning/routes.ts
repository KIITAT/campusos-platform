import { jsonBody, param, requiredParam, type PluginRoute } from '@campusos/module-framework'
import { classChoices, classPosts, createPost, grantExtension, handIn, openLink, postView, returnWork, saveTicks, studentPosts, submissionView, updatePost, withdrawPost, type Actor } from './api'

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
]
