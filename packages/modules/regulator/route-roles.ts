import type { Role } from '@campusos/module-framework'

/**
 * Who may call each route (decision 192). Every regulator write and export is an administrator's (decision 2186);
 * a student reads only their own statutory details.
 */
export const routeRoles: Record<string, readonly Role[]> = {}
