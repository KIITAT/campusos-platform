import { ADMIN, MEMBERS, STAFF, type Role } from '@campusos/module-framework'

export const STAFF_AND_PARENTS: readonly Role[] = [...STAFF, 'parent']

/**
 * Who may call each route (decision 192). The host refuses every other role
 * before the handler runs; each operation also rechecks the caller and the
 * conversation, because a role is only the way in. Students reach chat only
 * through meeting conversations, so message routes admit them and the
 * operations refuse them everywhere else (decision 1953).
 */
export const routeRoles: Record<string, readonly Role[]> = {
  'GET /conversations': MEMBERS,
  'POST /conversations': STAFF_AND_PARENTS,
  'POST /conversation/update': STAFF,
  'GET /channels': STAFF,
  'POST /channels/join': STAFF,
  'POST /leave': STAFF,
  'POST /members/add': STAFF,
  'POST /members/remove': STAFF,
  'GET /contacts': STAFF_AND_PARENTS,
  'GET /student-choices': STAFF,
  'GET /messages': MEMBERS,
  'GET /attachment': MEMBERS,
  'POST /messages': MEMBERS,
  'POST /messages/edit': MEMBERS,
  'POST /messages/delete': MEMBERS,
  'POST /read': MEMBERS,
  'GET /search': STAFF_AND_PARENTS,
  'GET /settings': ADMIN,
  'POST /settings': ADMIN,
  'GET /review': ADMIN,
  'GET /review/messages': ADMIN,
  'GET /export.csv': ADMIN,
}
