import { pages } from './pages'
import type { Actor } from './test-support.test'

type Field = { name: string; kind?: string; value?: string; options?: { value: string; label: string }[] | string; columns?: Field[] }

/** The forms of a page as the host draws them, with each select's options resolved from the loaded data. */
export async function forms(actor: Actor, path: string, query = '') {
  const page = pages.find((p) => p.path === path)!
  const data = await page.load(actor, new Request(`https://cafe.test/m/pos${path}${query}`))
  const resolve = (f: Field): Field => ({ ...f, options: typeof f.options === 'string' ? (data[f.options] as { value: string; label: string }[]) : f.options, columns: f.columns?.map(resolve) })
  return page.sections(data).flatMap((s) => (s.kind === 'form' ? [{ title: s.title!, path: s.path, fields: (s.fields as Field[]).map(resolve) }] : []))
}

export async function fields(actor: Actor, path: string, title: string, query = '') {
  const form = (await forms(actor, path, query)).find((f) => f.title === title)
  if (!form) throw new Error(`no form ${title}`)
  return Object.fromEntries(form.fields.map((f) => [f.name, f]))
}

/** What the host posts when a form is submitted untouched: empty values are left out. */
export const untouched = (byName: Record<string, Field>) => Object.fromEntries(Object.values(byName).flatMap((f): [string, string | string[]][] => {
  if (f.kind === 'checkbox') return [[f.name, f.value === 'true' ? 'true' : 'false']]
  if (f.kind === 'checkboxes') { const on = (f.value ?? '').split(',').filter(Boolean); return on.length ? [[f.name, on]] : [] }
  // A select preselects only a value that is among its options.
  if (f.kind === 'select') return (f.options as { value: string }[] | undefined)?.some((o) => o.value === f.value) ? [[f.name, f.value!]] : []
  return f.value ? [[f.name, f.value!]] : []
}))
