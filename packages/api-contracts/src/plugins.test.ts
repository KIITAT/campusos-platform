import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { matchRoute, pluginPaths, type Plugin } from '@campusos/module-framework'

import academic from '@campusos/module-academic/plugin'
import attendance from '@campusos/module-attendance/plugin'
import ceremonies from '@campusos/module-ceremonies/plugin'
import enrollment from '@campusos/module-enrollment/plugin'
import examinations from '@campusos/module-examinations/plugin'
import fees from '@campusos/module-fees/plugin'
import finance from '@campusos/module-finance/plugin'
import library from '@campusos/module-library/plugin'
import learning from '@campusos/module-learning/plugin'
import hostel from '@campusos/module-hostel/plugin'
import hr from '@campusos/module-hr/plugin'
import notices from '@campusos/module-notices/plugin'
import parents from '@campusos/module-parents/plugin'
import quizzes from '@campusos/module-quizzes/plugin'
import skills from '@campusos/module-skills/plugin'
import regulator from '@campusos/module-regulator/plugin'
import feedback from '@campusos/module-feedback/plugin'
import meetings from '@campusos/module-meetings/plugin'
import mentoring from '@campusos/module-mentoring/plugin'
import care from '@campusos/module-care/plugin'
import timetable from '@campusos/module-timetable/plugin'
import admissions from '@campusos/module-admissions/plugin'
import alumni from '@campusos/module-alumni/plugin'
import approvals from '@campusos/module-approvals/plugin'
import charts from '@campusos/module-charts/plugin'
import chat from '@campusos/module-chat/plugin'
import crm from '@campusos/module-crm/plugin'
import documents from '@campusos/module-documents/plugin'
import pos from '@campusos/module-pos/plugin'
import payments from '@campusos/module-payments/plugin'
import helpdesk from '@campusos/module-helpdesk/plugin'
import placement from '@campusos/module-placement/plugin'
import projects from '@campusos/module-projects/plugin'
import reports from '@campusos/module-reports/plugin'
import transport from '@campusos/module-transport/plugin'

/**
 * Every module, as the host will see it after installing the package.
 *
 * Importing each `plugin` entry already runs `validatePlugin` at module scope,
 * so simply getting this far proves none of them declares a route outside its
 * own base path, a duplicate, or an apiBasePath that contradicts its id.
 */
const PLUGINS: Plugin[] = [
  academic,
  attendance,
  ceremonies,
  enrollment,
  examinations,
  fees,
  finance,
  library,
  learning,
  hostel,
  meetings,
  hr,
  notices,
  parents,
  quizzes,
  skills,
  regulator,
  feedback,
  mentoring,
  care,
  timetable,
  admissions,
  alumni,
  approvals,
  charts,
  chat,
  crm,
  documents,
  pos,
  payments,
  helpdesk,
  placement,
  projects,
  reports,
  transport,
]

const MODULES_DIR = join(process.cwd(), '..', 'modules')

const documented = (p: Plugin) =>
  new Set(
    Object.entries(p.openapiPaths).flatMap(([path, ops]) =>
      Object.keys(ops as object).map((m) => `${m.toUpperCase()} ${path}`),
    ),
  )

const declared = (p: Plugin) => new Set(pluginPaths(p))

test('every module ships a plugin entry the host can load', () => {
  const onDisk = readdirSync(MODULES_DIR).filter((d) =>
    existsSync(join(MODULES_DIR, d, 'package.json')),
  )
  assert.equal(
    PLUGINS.length,
    onDisk.length,
    `packages/modules has ${onDisk.length} modules, this test loads ${PLUGINS.length}`,
  )
  assert.equal(new Set(PLUGINS.map((p) => p.manifest.id)).size, PLUGINS.length)
})

test('every module carries the migrations that build its own tables', () => {
  // A plugin that installs and then 500s on its first query because its tables
  // were never created is the failure this prevents.
  for (const p of PLUGINS) {
    const dir = join(MODULES_DIR, p.manifest.id, 'migrations')
    assert.ok(existsSync(dir), `${p.manifest.id} has no migrations/`)
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql'))
    assert.ok(files.length > 0, `${p.manifest.id} has an empty migrations/`)
    // Ordered by name, so the numbering has to be the ordering.
    assert.deepEqual(files, [...files].sort(), `${p.manifest.id}: migrations misordered`)
  }
})

test('what a module documents and what it answers are the same set', () => {
  // The OpenAPI fragment is what the Flutter client generates against. A route
  // that exists but is undocumented is invisible to it; a documented route that
  // does not exist is a 404 the client cannot predict.
  for (const p of PLUGINS) {
    assert.deepEqual(
      [...declared(p)].sort(),
      [...documented(p)].sort(),
      `${p.manifest.id}: routes and OpenAPI disagree`,
    )
  }
})

test('the whole product still answers the same number of endpoints', () => {
  // The monorepo had 94 route *files*, several exporting both a GET and a POST;
  // these tables declared 101 endpoints, which was the same surface counted
  // honestly. Finance added 8 more, fees three for issuing and refunds, hr two
  // for paying a month's salaries, and the academic core fifteen for curricula,
  // the prerequisite chain and a student's record, enrollment eight for
  // registration itself, and six more for the degree audit, finalising a course
  // and the scale a programme grades on. HR then became the whole of HR --
  // employment history, leave policy, shifts, recruitment, appraisals, claims
  // and advances, salary structures, tax and gratuity -- and went from 17 to
  // 110. Ceremonies arrived with 18, quizzes with 22, skills with 12 and
  // feedback with 19; the examination cycle added 18 to examinations, fees
  // three for charges on one student, academic two for the student profile;
  // fees 14 more for bank transfers and demand letters; mentoring arrived
  // with 16; class changes added 3 to academic and excused absence 7 to
  // attendance; student care arrived with 24, and notices 4 more for a
  // notice's own page and the documents that go with it. Finance then became
  // the whole of the books -- receivables and payables, GST and TDS, the bank,
  // stock, buying and selling, fixed assets, funds and the statements -- and
  // went from 13 to 183; the timetable solver arrived with 41. CSV import then
  // gave eleven modules the same three: what it imports, a template, and run.
  // P0-08 added two to hr: the payroll basis, read and set.
  // P1-08b added two to academic: a student's recorded choices, read and set.
  // and one to parents: a student of 18 keeps or ends a guardian's access.
  // P1-06a added four to hr: a person's statutory details, read and set, and professional tax slabs, read and set.
  // A regression guard on the conversion, not a target.
  const total = PLUGINS.reduce((n, p) => n + p.routes.length, 0)
  // P1-06b: +2 (hr tax declarations and previous employment)
  // P1-06d: +2 (hr gratuity provision valuations, read and value)
  // P1-04: +4 (finance: GST filing mark, reopen request, close checklist, subledger report). P1-06c: +11 (hr: ECR, ESI file, bank advice, payslip PDF, dues, remittances read/record/void, reissue, tax statement, 24Q working statement)
  // P1-05a: +4 (finance: CMP-08 working, GSTR-2B import, match, imports read). P1-05b: +7 (finance: TDS challans record, void, read; quarter CSV; deductions; interest; certificate PDF)
  // P2-16: +22 (crm: pipeline, lead detail, settings; 19 writes for leads, activities, conversion, erasure and settings)
  // P2-14: +27 (projects: projects, members, stages, milestones, tasks, timesheets, cost rates, billing, costing, profitability)
  // MG-65 (Odoo parity): +10 (crm: forecast, report, duplicates; notes, scripts, script delete, team auto-assign, capture, import, merge)
  // P2-05: +10 (reports: datasets, reports read/create/update/archive/run, run CSV, Parquet, dashboard)
  // P1-05d: +4 (finance: deductor details read and save, section return codes, statement file)
  // P1-03a: +1 (fees: the reconciliation of the student ledgers to the receivable)
  // P1-07a: +1 (enrollment: a section's membership follows registration); P1-13a: +2 (attendance: the daily register, read and mark)
  // P1-03b: +3 (fees: void a receipt, a cheque returned unpaid, void an invoice)
  // P1-03e: +4 (hostel: room fee and term charges; transport: route fee and term charges)
  // P1-07b: +1 (examinations: grant or revoke an eligibility waiver)
  // P1-07c: +3 (examinations: a student asks for a mark review, an administrator decides it, reviews read; revise now proposes)
  // P1-03c: +5 (fees: account UPI, statement page, match, receipt a line; parents: report a child's payment)
  // P2-19: +8 (documents: list, file, assent record, verify, upload, request, sign, close)
  // P1-13b: +4 (examinations: school report card template, entry, publication, and the PDF)
  // P1-13c: +2 (academic: a school class's next class, promote and detain a section)
  // P1-13d: +5 (ceremonies: transfer certificate list, issue, read, void, and the PDF)
  // P1-09c: +5 (academic: student search; fees: receipt search and student picker; library: book search; parents: student picker)
  // P1-02b: +1 (notices: POST /preferences/email, the notification e-mail opt-out)
  // P2-23: +2 (finance: approvals feed; academic: years)
  // P1-03d: +3 (fees: late-fee rules, listed, added, removed)
  // P2-22a: +22 (library: sessions, desk and presence; hostel: presence, curfew ladder, late-stay and consent)
  // P2-22b: +6 (hostel: night view, headcount, resident view, room view, record and withdraw discipline)
  // P1-03f: +4 (fees: credit a charge, list credits, request and decide a receipt repair)
  // P2-22d, P2-22e: +26 (hostel: mess 16, room requests, condition checklist and damage charge 10)
  // P2-22c: +14 (hostel: maintenance tickets, photos, categories, lifecycle and escalation)
  // P2-01: +8 (approvals: inbox, decisions, rules and delegations)
  // P2-28a: +16 (chat: conversations, channels, members, contacts, student choices, messages, edits, deletes, read marks, search)
  // P2-24: +72 (pos: outlet, menu, orders, kitchen, billing, credits, registers, reports, print, guests, posting)
  // P3-01a: +3 (enrollment: credit limits set, deleted and listed)
  // P3-01b: +4 (academic: programme exit award, exit options, exit, re-entry)
  // P3-01d: +7 (regulator: NAD batches built, discarded, marked uploaded, closed, listed, downloaded, and their blocked lists)
  // P3-01c: +17 (regulator: settings, student and staff facts, programmes, intakes, posts, progressions, account heads; the module's three import routes)
  // P2-28b: +6 (chat: attachment download, retention settings read and write, safeguarded review list, messages and CSV export; the send route gains files, no new route)
  // P2-24c: +19 (pos: menu copy and rollup, kitchen screen and availability, guest table orders, recipes, stock and its reports)
  // P3-01, P3-02 (cuts e to h): +22 (examinations: outcomes, mapping and attainment 14; regulator: four returns, read and CSV, 8)
  // P2-34: +2 (fees: offline payer list, slip lookup)
  // P2-31c: +3 (finance: look for bank matches, switch the assistant, decide a proposal)
  // P2-40a: +11 (meetings)
  // P2-40b: +1 (meetings: the picker for one student's parents)
  // P2-24b: +7 (pos: offline arm, pack, upload, end, release, leases, flagged bills)
  // P2-39 a: +9 (learning: classes, posts, correct, withdraw, ticks, my homework, one post, its link)
  // P2-39 c: +4 (learning: hand in, return, more time, one hand-in)
  // P2-39 g part A: +14 (learning: staff training)
  // P2-39 d part A: +6 (learning: add a file, remove it, download it, the settings, the switch, the space)
  // P2-39 e part A: +11 (learning: material classes, the material, one item, its link, three writes each of units and items, confirm)
  // P2-24b fix: +1 (pos: move a series forward after a restore)
  assert.equal(total, 1201, `expected 1201 endpoints across all modules, found ${total}`)
})

test('a longer path is never swallowed by a shorter one', () => {
  // /sessions/close must not be matched by /sessions, which is exactly what a
  // naive prefix router does.
  const found = matchRoute(attendance.routes, 'POST', '/sessions/close')
  assert.equal(found?.path, '/sessions/close')
  assert.equal(matchRoute(attendance.routes, 'GET', '/sessions')?.path, '/sessions')
  assert.equal(matchRoute(attendance.routes, 'GET', '/sessions/nope'), null)
})

test('a method that is not declared does not fall through to another', () => {
  assert.equal(matchRoute(library.routes, 'DELETE', '/titles'), null)
  assert.equal(matchRoute(library.routes, 'PUT', '/settings')?.method, 'PUT')
  assert.equal(matchRoute(library.routes, 'GET', '/settings')?.method, 'GET')
})

test('only the document routes return bytes instead of JSON', () => {
  const raw = PLUGINS.flatMap((p) =>
    p.routes.filter((r) => r.raw).map((r) => `${p.manifest.id}${r.path}`),
  )
  assert.deepEqual(raw.sort(), [
    'academic/imports/template',
    'admissions/imports/template',
    'alumni/imports/template',
    'ceremonies/certificate.pdf',
    'ceremonies/transfer-certificate.pdf',
    'documents/file',
    'documents/receipt.pdf',
    'examinations/admit-card.pdf',
    'examinations/grade-report.pdf',
    'examinations/imports/template',
    'examinations/outcomes/attainment.csv', 'examinations/outcomes/programme-attainment.csv',
    'examinations/paper.pdf',
    'examinations/report-card.pdf',
    'examinations/transcript.pdf',
    'fees/demand-letter.pdf',
    'fees/receipt.pdf',
    'finance/imports/template',
    'finance/invoices/pdf',
    'finance/orders/pdf',
    'finance/payments/pdf',
    'finance/reports/export.csv',
    'finance/tds/certificate.pdf',
    'finance/tds/quarter',
    'finance/tds/statement',
    'hostel/imports/template',
    'hostel/tickets/photo',
    'hr/imports/template',
    'hr/payroll/bank-advice',
    'hr/payroll/ecr',
    'hr/payroll/esi',
    'hr/payroll/payslip.pdf',
    'hr/payroll/tax-statement.pdf',
    'hr/payroll/tds-quarter',
    'learning/file',
    'learning/link',
    'learning/material/link',
    'learning/training/link',
    'library/imports/template',
    'meetings/join',
    'mentoring/imports/template',
    'mentoring/leave/document.pdf',
    'notices/board/attachment',
    'placement/imports/template',
    'regulator/imports/template',
    'regulator/nad/batches/file',
    'regulator/returns/aishe/csv',
    'regulator/returns/naac/csv',
    'regulator/returns/nirf/csv',
    'regulator/returns/udise/csv',
    'reports/reports/parquet',
    'reports/runs/csv',
    'timetable/live/pdf',
    'timetable/my/pdf',
    'timetable/runs/pdf',
    'transport/imports/template',
  ])
})

test('a plugin declares nothing outside its own base path', () => {
  for (const p of PLUGINS) {
    for (const path of Object.keys(p.openapiPaths)) {
      assert.ok(
        path.startsWith(p.manifest.apiBasePath),
        `${p.manifest.id} documents ${path}`,
      )
    }
  }
})

test('dependencies name modules that exist', () => {
  const ids = new Set(PLUGINS.map((p) => p.manifest.id))
  for (const p of PLUGINS) {
    for (const dep of [...p.manifest.dependsOn, ...(p.manifest.softDependsOn ?? [])]) {
      assert.ok(ids.has(dep), `${p.manifest.id} depends on unknown module ${dep}`)
    }
  }
})

test('every nav entry points at a page the module actually declares', () => {
  // The manifest's nav and the page table are written in different files and
  // drifted the moment the pages moved out of the host: academic advertised
  // /timetable and /sections while declaring / and /cohorts. A nav entry that
  // 404s is worse than no nav entry.
  for (const p of PLUGINS) {
    const declared = new Set((p.pages ?? []).map((page) => page.path))
    for (const entry of p.manifest.navEntries) {
      const prefix = `/m/${p.manifest.id}`
      assert.ok(
        entry.href === prefix || entry.href.startsWith(`${prefix}/`),
        `${p.manifest.id}: ${entry.href} is outside its own page space`,
      )
      const pathname = new URL(entry.href, 'https://campus.invalid').pathname
      const path = pathname === prefix ? '/' : pathname.slice(prefix.length)
      assert.ok(
        declared.has(path),
        `${p.manifest.id}: nav points at ${path}, which is not a declared page`,
      )
    }
  }
})

test('a page nobody may open is not in anybody’s menu', () => {
  for (const p of PLUGINS) {
    for (const page of p.pages ?? []) {
      if (!page.menu) continue
      assert.ok(page.roles.length > 0, `${p.manifest.id}: ${page.path} has a menu and no roles`)
      for (const role of page.roles) {
        assert.ok(
          p.manifest.rolesWithAccess.includes(role),
          `${p.manifest.id}: ${page.path} admits ${role}, which the manifest does not`,
        )
      }
    }
  }
})

test('every form on a page posts to a route the module answers', () => {
  // A form whose action does not exist is a button that 404s, and nothing else
  // in the codebase would catch it.
  for (const p of PLUGINS) {
    for (const page of p.pages ?? []) {
      // Forgiving stand-in data: this test is about where a form posts, not
      // about what a page renders, and a section builder should not have to be
      // written defensively to be inspectable.
      const blank = new Proxy(
        {},
        { get: () => [] },
      ) as Record<string, unknown>
      const data = p.manifest.id === 'timetable' ? new Proxy({
        office: true, faculty: false, termId: 'term', query: {}, check: null, settings: {},
        run: { id: 'run', termId: 'term', status: 'draft', createdAt: new Date('2026-10-05T09:00:00Z'), stats: {}, cost: {} }, term: { name: 'Term' },
        index: { sections: [], teachers: [], rooms: [] }, grid: null, noCurrentTerm: true,
      }, { get: (target, key) => Reflect.has(target, key) ? Reflect.get(target, key) : [] }) : p.manifest.id === 'finance' ? new Proxy({
        admin: true, query: {}, settings: {}, totals: {}, report: null,
        from: '2026-10-01', to: '2026-10-05', on: '2026-10-05', compare: false,
      }, { get: (target, key) => Reflect.has(target, key) ? Reflect.get(target, key) : [] }) : p.manifest.id === 'attendance' ? new Proxy({
        policy: { requireSignedScans: true, acceptLateSync: true, maxLateSyncHours: 24, clockSkewSeconds: 60 },
      }, { get: (target, key) => Reflect.has(target, key) ? Reflect.get(target, key) : [] }) : blank

      for (const section of page.sections(data)) {
        // A list view's bulk actions are forms too.
        if (section.kind === 'table') {
          for (const b of section.bulk ?? []) {
            assert.ok(
              p.routes.some((r) => r.method === 'POST' && r.path === b.path),
              `${p.manifest.id}: ${page.path} bulk-posts to ${b.path}, which is not a route`,
            )
          }
        }
        if (section.kind !== 'form') continue
        const method = section.method ?? 'POST'
        if (method === 'GET') {
          assert.ok(p.pages?.some(target => target.path === section.path), `${p.manifest.id}: filter opens an undeclared page ${section.path}`)
          continue
        }
        assert.ok(
          p.routes.some((r) => r.method === method && r.path === section.path),
          `${p.manifest.id}: ${page.path} posts to ${method} ${section.path}, which is not a route`,
        )
      }

      // And a record's lifecycle buttons, when it offers them.
      const doc = page.record?.(data)?.docStatus
      for (const path of [doc?.submit, doc?.cancel, doc?.amend].filter(Boolean) as string[]) {
        assert.ok(
          p.routes.some((r) => r.method === 'POST' && r.path === path),
          `${p.manifest.id}: ${page.path} offers ${path}, which is not a route`,
        )
      }
    }
  }
})

test('no module reaches for the owner connection', async () => {
  // A plugin runs as the application role, under row level security, and its
  // bundle cannot open a pool of its own. Code that reaches for the owner
  // connection passes every test in this workspace -- where it can -- and
  // fails the first time an installed module runs it. So: never, statically.
  const { readdirSync, readFileSync, statSync } = await import('node:fs')
  const { join, resolve } = await import('node:path')
  const root = resolve(import.meta.dirname, '../../modules')
  const OWNER_ONLY = /\b(authDb|invitedAccess|bindInvitedUser|corePool)\b/
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f)
      if (f === 'node_modules' || f === 'migrations') return []
      return statSync(p).isDirectory() ? walk(p) : [p]
    })
  const offenders = walk(root)
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.ts$/.test(f))
    .filter((f) => OWNER_ONLY.test(readFileSync(f, 'utf8')))
  assert.deepEqual(offenders, [], `module code reaching for the owner connection: ${offenders.join(', ')}`)
})
