import type { PluginActor, PluginColumn, PluginField, PluginForm, PluginPage, PluginSection, Role } from '@campusos/module-framework'
import { ADMIN, STAFF } from './api/core'

export const field = (name: string, label: string, kind: PluginField['kind'] = 'text', optional = false, hint?: string): PluginField => ({ name, label, kind, optional, hint })
export const pick = (name: string, label: string, options: PluginField['options'], optional = false): PluginField => ({ name, label, kind: 'select', options, optional })
export const hidden = (name: string, value: string): PluginField => ({ name, label: '', kind: 'hidden', value })
export const form = (title: string, path: string, fields: PluginField[], roles: readonly Role[] = ADMIN): PluginForm => ({ kind: 'form', title, path, fields, submit: title, roles: [...roles], placement: 'inline' })
export const table = (title: string, rows: string, columns: PluginColumn[], empty = 'Nothing here.'): PluginSection => ({ kind: 'table', title, rows, columns, empty })
export function screen<Data extends Record<string, unknown>>(
  definition: Omit<PluginPage, 'load' | 'sections'> & { load: (actor: PluginActor, request: Request) => Promise<Data>; sections: (data: Data) => PluginSection[] },
): PluginPage {
  return { ...definition, sections: (data) => definition.sections(data as Data) }
}
export { ADMIN, STAFF }
