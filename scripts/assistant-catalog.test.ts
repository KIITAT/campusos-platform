/**
 * The assistant tool catalogue (P2-25a1, pair 12).
 *
 * Every module's plugin is loaded as the host loads it. The catalogue is exactly
 * the 18 tools the plan approves, each source is a plain GET whose route roles
 * include the tool's roles (checked against the committed role matrix), and a
 * plugin that is unsigned, legacy, older or tampered registers nothing or is
 * refused. When `dist/plugins` has been packed, the manifest in each archive must
 * carry the same descriptors as the loaded plugin.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { before, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { registerAiTools, type ToolDef } from '../packages/module-framework/src/ai-tools'
import type { Plugin, Role } from '../packages/module-framework/src/index'

const root = resolve(import.meta.dirname, '..')
const MODULES = join(root, 'packages', 'modules')
const COLUMNS: [Role, number][] = [
  ['super_admin', 0], ['institution_admin', 1], ['hod', 2], ['faculty', 3], ['accounts_staff', 4],
  ['library_staff', 5], ['hostel_staff', 6], ['student', 7], ['parent', 8], ['pending', 9],
]

const EXPECTED = [
  'academic_curriculum', 'academic_prerequisite', 'academic_terms',
  'attendance_marks', 'attendance_rules', 'attendance_summary',
  'fees_items', 'fees_refund', 'fees_scholarship',
  'finance_balance', 'finance_budget', 'finance_period',
  'hostel_beds', 'hostel_blocks', 'hostel_rooms',
  'library_catalogue', 'library_count', 'library_rules',
]

const plugins: Plugin[] = []
before(async () => {
  for (const id of readdirSync(MODULES).filter((d) => existsSync(join(MODULES, d, 'plugin.ts'))).sort()) {
    plugins.push(((await import(pathToFileURL(join(MODULES, id, 'plugin.ts')).href)) as { plugin: Plugin }).plugin)
  }
})

const tools = (): ToolDef[] => plugins.flatMap((p) => [...registerAiTools(p, p.manifest)])
const matrix = readFileSync(join(root, 'docs', 'route-roles.matrix.txt'), 'utf8')

test('the catalogue is exactly the 18 approved tools, each owned by its own module', () => {
  const all = tools()
  assert.deepEqual(all.map((t) => t.id).sort(), EXPECTED)
  assert.equal(new Set(all.map((t) => t.id)).size, 18)
  const owners = new Set(plugins.filter((p) => (p.manifest.aiTools ?? []).length).map((p) => p.manifest.id))
  assert.deepEqual([...owners].sort(), ['academic', 'attendance', 'fees', 'finance', 'hostel', 'library'])
  for (const t of all) assert.ok(t.id.startsWith(`${t.module}_`))
  // Every other module is a legacy plugin: it contributes zero tools.
  for (const p of plugins.filter((p) => !owners.has(p.manifest.id))) assert.deepEqual(registerAiTools(p, p.manifest), [])
})

test('each source is a GET whose role row in the committed matrix admits every role of the tool', () => {
  for (const t of tools()) {
    assert.ok(t.roles.every((r) => r !== 'parent' && r !== 'pending'), t.id)
    for (const path of t.paths) {
      const line = matrix.split(/\r?\n/).find((l) => l.startsWith(`GET /api/v1/modules/${t.module}${path} `))
      assert.ok(line, `${t.id}: no GET ${path} in the matrix`)
      const letters = line!.trim().split(/\s+/)[2]!
      for (const r of t.roles) assert.notEqual(letters[COLUMNS.find(([name]) => name === r)![1]], '.', `${t.id} role ${r} on ${path}`)
    }
  }
})

test('the limits are in the descriptors: 25 words, at most 8 columns, longer timeouts only where R9 says', () => {
  for (const t of tools()) {
    assert.ok(t.description.trim().split(/\s+/).length <= 25, t.id)
    assert.ok(t.columns.length <= 8, t.id)
    assert.equal(t.statementTimeoutMs ?? 3000, t.id === 'finance_balance' || t.id === 'finance_budget' ? 10000 : 3000)
  }
  // Self tools never take a student argument, and name the verified actor's own scope.
  for (const t of tools().filter((x) => x.scope === 'self')) assert.deepEqual(t.roles, ['student'])
})

test('unsigned, older, tampered and legacy installs keep their existing behaviour', () => {
  const finance = plugins.find((p) => p.manifest.id === 'finance')!
  const legacy = plugins.find((p) => p.manifest.id === 'notices')!
  // Unsigned development installs and legacy bundles contribute zero tools.
  assert.deepEqual(registerAiTools(finance, null), [])
  assert.deepEqual(registerAiTools(legacy, legacy.manifest), [])
  // A verified manifest from an older archive, or with a changed descriptor, is refused outright.
  assert.throws(() => registerAiTools(finance, { ...finance.manifest, version: '0.0.1' }), /aiTools/)
  const { aiTools: _drop, ...older } = finance.manifest
  void _drop
  assert.throws(() => registerAiTools(finance, older), /aiTools/)
  const tampered = structuredClone(finance.manifest)
  tampered.aiTools![0]!.paths = ['/journals']
  assert.throws(() => registerAiTools(finance, tampered), /aiTools/)
  const reworded = structuredClone(finance.manifest)
  reworded.aiTools![0]!.keywords = [...reworded.aiTools![0]!.keywords, 'extra']
  assert.throws(() => registerAiTools(finance, reworded), /aiTools/)
})

test('a packed archive carries the same descriptors as the loaded plugin', { skip: !existsSync(join(root, 'dist', 'plugins', 'packed.json')) }, () => {
  const packed = JSON.parse(readFileSync(join(root, 'dist', 'plugins', 'packed.json'), 'utf8')) as { plugins: { id: string; manifest: { aiTools?: unknown } }[] }
  assert.equal(packed.plugins.flatMap((p) => (p.manifest.aiTools as unknown[] | undefined) ?? []).length, 18)
  for (const p of packed.plugins) {
    const loaded = plugins.find((x) => x.manifest.id === p.id)!
    assert.equal(JSON.stringify(p.manifest.aiTools ?? []), JSON.stringify(loaded.manifest.aiTools ?? []))
  }
})

test('R1: each module that publishes tools is at least one minor above origin/main at b768c65', () => {
  const atLeast = (have: string, want: string) => {
    const [a, b] = [have, want].map((v) => v.split('.').map(Number) as [number, number, number])
    return a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] >= b[2])))
  }
  const floor: Record<string, string> = { finance: '0.25.0', fees: '0.40.0', library: '0.27.0', hostel: '0.27.0', academic: '0.21.0', attendance: '0.26.0' }
  for (const [id, v] of Object.entries(floor)) assert.ok(atLeast(plugins.find((p) => p.manifest.id === id)!.manifest.version, v), `${id} is below ${v}`)
})

/** The host's preselection words a question and a keyword the same way (web lib/assistant/prompt.ts). */
const words = (s: string) => ' ' + s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' '

test('questions a person actually asks reach their tool through its keywords (P2-25a2 eval)', () => {
  const all = tools()
  const hits = (q: string, id: string) => all.find((t) => t.id === id)!.keywords.some((k) => words(q).includes(words(k)))
  assert.ok(hits('How many credits does NEED15 require?', 'fees_scholarship'), 'a scholarship code with no other word')
  assert.ok(hits('What grade points in CS102 are required for DS201?', 'academic_prerequisite'), 'required, with no word prerequisite')
  assert.ok(hits('Which course must precede CS201?', 'academic_prerequisite'))
})
