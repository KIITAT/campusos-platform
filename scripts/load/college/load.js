/* global __ENV, __VU, __ITER -- k6 runtime globals */
// People of the made-up college at work (k6). One scene per run: SCENE = weekday | lesson | results | feeday | quiz | monthend | pages | signin.
//   DATA=/data/data.json (from load-data.sql)  BASE=https://college.pixan.test  PEOPLE=200  MINUTES=3  WARM=30
// Give k6 many source addresses (--local-ips): the proxy and the product count requests per address, and people do not share one.
import http from 'k6/http'
import crypto from 'k6/crypto'
import encoding from 'k6/encoding'
import exec from 'k6/execution'
import { SharedArray } from 'k6/data'
import { Counter, Trend } from 'k6/metrics'
import { sleep } from 'k6'

// One shared copy of the long lists: a plain object would be copied into every person's own memory.
const FILE = __ENV.DATA || '/data/data.json'
const list = (name) => new SharedArray(name, () => JSON.parse(open(FILE))[name] || [])
const D = { ids: list('ids'), devices: list('devices'), lessons: list('lessons'), quizzes: list('quizzes'), ...new SharedArray('rest', () => { const d = JSON.parse(open(FILE)); for (const k of ['ids', 'devices', 'lessons', 'quizzes', 'children', 'invoices']) delete d[k]; return [d] })[0] }
const BASE = __ENV.BASE || 'https://college.pixan.test'
const SCENE = __ENV.SCENE || 'weekday'
const PEOPLE = Number(__ENV.PEOPLE || 100)
const WARM = Number(__ENV.WARM || 30)
const SECONDS = Number(__ENV.MINUTES || 3) * 60
const THINK = Number(__ENV.THINK || 10)
const RATE = Number(__ENV.RATE || 10)

const took = new Trend('took', true)
const hits = new Counter('hits')
const refused = new Counter('refused')
const failed = new Counter('failed')

const people = (n, exec) => ({ executor: 'ramping-vus', exec, startVUs: 0, stages: [{ duration: `${WARM}s`, target: n }, { duration: `${SECONDS}s`, target: n }], gracefulRampDown: '5s', gracefulStop: '15s' })
const arrivals = (perSecond, exec, vus) => ({ executor: 'ramping-arrival-rate', exec, startRate: 1, timeUnit: '60s', preAllocatedVUs: vus, maxVUs: vus * 3, stages: [{ duration: `${WARM}s`, target: Math.round(perSecond * 60) }, { duration: `${SECONDS}s`, target: Math.round(perSecond * 60) }], gracefulStop: '15s' })
const SCENES = {
  weekday: () => ({ all: people(PEOPLE, 'weekday') }),
  // RATE lessons a second start, each with 33 students who scan; a few other people are about.
  lesson: () => ({ lessons: arrivals(RATE, 'lesson', Math.ceil(RATE * 60) + 20), others: people(PEOPLE, 'weekday') }),
  lists: () => ({ lessons: arrivals(RATE, 'teacherList', Math.ceil(RATE * 60) + 20), others: people(PEOPLE, 'weekday') }),
  results: () => ({ visitors: arrivals(RATE, 'results', Math.ceil(RATE * 20) + 50) }),
  feeday: () => ({ families: people(PEOPLE, 'family'), office: people(30, 'office') }),
  quiz: () => ({ takers: { executor: 'per-vu-iterations', exec: 'quiz', vus: PEOPLE, iterations: 1, maxDuration: `${SECONDS + 180}s` } }),
  monthend: () => ({ office: people(20, 'monthEnd'), others: people(PEOPLE, 'weekday') }),
  pages: () => ({ one: { executor: 'per-vu-iterations', exec: 'eachPage', vus: 1, iterations: Number(__ENV.TIMES || 10), maxDuration: '30m' } }),
  signin: () => ({ all: arrivals(RATE, 'signIn', 50) }),
}
export const options = { scenarios: SCENES[SCENE](), insecureSkipTLSVerify: true, discardResponseBodies: true, noConnectionReuse: false, summaryTrendStats: ['count', 'avg', 'p(50)', 'p(90)', 'p(95)', 'p(99)', 'max'],
  hosts: __ENV.ADDRESS ? { 'college.pixan.test': __ENV.ADDRESS } : {}, noCookiesReset: true, tags: {}, systemTags: ['status', 'scenario'] }

const pad = (i, n) => String(i).padStart(n, '0')
const any = (n) => 1 + Math.floor(Math.random() * n)
const pick = (list) => { let r = Math.random() * list.reduce((s, x) => s + x[0], 0); for (const x of list) if ((r -= x[0]) < 0) return x; return list[0] }
const started = Date.now()
const warm = () => exec.instance.currentTestRunDuration < WARM * 1000

function record(res, name) {
  if (warm()) return res
  const t = { name }
  hits.add(1, t)
  if (res.status === 429) refused.add(1, t)
  else if (res.status === 0 || res.status >= 400) { failed.add(1, { name, code: String(res.status) }); took.add(res.timings.duration, t) }
  else took.add(res.timings.duration, t)
  return res
}
const headers = (who, more) => Object.assign({ Cookie: `__Secure-authjs.session-token=load-${who}`, 'Accept-Encoding': 'gzip' }, more)
function page(who, path, name) {
  const res = record(http.get(BASE + path, { headers: headers(who, { 'sec-fetch-mode': 'navigate' }), redirects: 0 }), name)
  // Every page asks for the inbox in advance, twice, as the browser does.
  record(http.get(`${BASE}/m/notices/inbox?_rsc=${__ITER}`, { headers: headers(who, { rsc: '1', 'next-router-prefetch': '1', 'next-router-segment-prefetch': '/_tree', 'next-url': path }) }), 'inbox prefetch')
  return res
}
const api = (who, path, name, text) => record(http.get(`${BASE}/api/v1/modules${path}`, { headers: headers(who), responseType: text ? 'text' : 'none' }), name)
const post = (who, path, body, name, text) => record(http.post(`${BASE}/api/v1/modules${path}`, JSON.stringify(body), { headers: headers(who, { 'content-type': 'application/json', origin: BASE }), responseType: text ? 'text' : 'none' }), name)
const think = (s = THINK) => sleep(s * (0.5 + Math.random()))

const ROLES = {
  student: { login: () => `s${pad(any(D.n), 6)}`, pages: [[25, '/', 'student home'], [18, '/m/attendance/me', 'my attendance'], [12, '/m/notices/inbox', 'inbox'], [10, '/m/examinations/me', 'my results'], [8, '/m/learning/material', 'course material'], [7, '/m/fees/me', 'my fees'], [7, '/m/academic', 'timetable'], [5, '/m/quizzes/me', 'my quizzes'], [5, '/m/library/catalogue', 'library catalogue'], [3, '/m/notices', 'notice board']] },
  teacher: { login: () => `t${pad(any(D.teachers), 5)}`, pages: [[25, '/', 'teacher home'], [30, '/m/attendance', 'teacher attendance'], [12, '/m/academic/week', 'teacher week'], [10, '/m/learning', 'teacher learning'], [8, '/m/examinations', 'teacher examinations'], [8, '/m/notices/inbox', 'inbox'], [7, '/m/mentoring/mentees', 'my mentees']] },
  parent: { login: () => `p${pad(any(D.parents), 6)}`, pages: [[40, '/', 'parent home'], [45, '/m/parents', 'my children'], [15, '/m/notices/inbox', 'inbox']] },
  office: { login: () => `o${pad(4 + any(30), 5)}`, pages: [[25, '/', 'office home'], [20, '/m/fees', 'fees'], [15, '/m/fees/dues', 'fee dues'], [25, () => `/m/fees/student?studentId=${D.ids[any(D.n) - 1]}`, 'fee account of a student'], [15, '/m/fees/transfers', 'bank transfers']] },
  admin: { login: () => `o${pad(any(4), 5)}`, pages: [[30, '/', 'admin home'], [15, '/admin/users', 'people'], [15, '/m/attendance', 'admin attendance'], [15, '/m/academic', 'admin academic'], [15, '/m/examinations', 'admin examinations'], [10, '/m/reports', 'reports']] },
}
const MIX = [[75, 'student'], [10, 'teacher'], [8, 'parent'], [6, 'office'], [1, 'admin']]

function visit(roleName, count) {
  const role = ROLES[roleName]
  const who = role.login()
  for (let k = 0; k < count; k++) {
    const p = k === 0 ? role.pages[0] : pick(role.pages)
    page(who, typeof p[1] === 'function' ? p[1]() : p[1], p[2])
    think()
  }
}
export function weekday() {
  if (__ITER === 0) sleep(Math.random() * THINK)
  visit(pick(MIX)[1], 5)
}

const der = (raw) => { // the two halves of an ECDSA signature as the DER the product expects
  const int = (b) => { let i = 0; while (i < 31 && b[i] === 0) i++; const v = Array.from(b.slice(i)); if (v[0] & 128) v.unshift(0); return [2, v.length, ...v] }
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))]
  return new Uint8Array([48, body.length, ...body])
}
let key
const uuid = () => globalThis.crypto.randomUUID()
const bytesOf = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u }
const lessonOf = () => D.lessons[exec.scenario.iterationInTest % D.lessons.length]

/** One lesson: the teacher opens it and shows the code; 33 of 40 students scan within a minute; the teacher sets two by hand and closes. */
export async function lesson() {
  if (!key) key = await globalThis.crypto.subtle.importKey('jwk', D.key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const [slot, teacher, g] = lessonOf()
  const t = `t${pad(teacher, 5)}`
  page(t, '/m/attendance', 'teacher attendance')
  const opened = post(t, '/attendance/sessions', { slotId: slot }, 'open a lesson', true)
  if (opened.status >= 300) return
  const id = opened.json().id
  let qr, until = 0
  for (let k = 0; k < 33; k++) {
    if (Date.now() > until) { const r = api(t, `/attendance/sessions/qr?sessionId=${id}`, 'show the code', true); if (r.status !== 200) return; const b = r.json(); qr = b.qr; until = Date.now() + b.expiresInMs }
    const i = (g - 1) * 40 + k + 1
    const text = JSON.stringify({ version: 1, institutionId: D.inst, studentId: D.ids[i - 1], deviceId: D.devices[i - 1], qr, capturedAt: new Date().toISOString(), nonce: uuid(), latitude: 20.3 + g * 0.00001 + Math.random() * 0.0003, longitude: 85.8 + (g % 50) * 0.00002 + Math.random() * 0.0003, accuracyM: 12.5 })
    const sig = new Uint8Array(await globalThis.crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, bytesOf(text)))
    post(`s${pad(i, 6)}`, '/attendance/scan/signed', { payload: encoding.b64encode(text, 'rawurl'), signature: encoding.b64encode(der(sig).buffer, 'rawurl') }, 'scan')
    sleep(1 + Math.random())
  }
  for (const k of [34, 35]) post(t, '/attendance/override', { sessionId: id, studentId: D.ids[(g - 1) * 40 + k - 1], reason: 'Phone not working, seen in class' }, 'mark by hand')
  post(t, '/attendance/sessions/close', { sessionId: id }, 'close a lesson')
}
/** The same lesson without codes: the teacher sets each of the 33 by hand, two seconds apart. */
export function teacherList() {
  const [slot, teacher, g] = lessonOf()
  const t = `t${pad(teacher, 5)}`
  page(t, '/m/attendance', 'teacher attendance')
  const opened = post(t, '/attendance/sessions', { slotId: slot }, 'open a lesson', true)
  if (opened.status >= 300) return
  const id = opened.json().id
  api(t, `/attendance/sessions/roster?sessionId=${id}`, 'class list')
  for (let k = 1; k <= 33; k++) { post(t, '/attendance/override', { sessionId: id, studentId: D.ids[(g - 1) * 40 + k - 1], reason: 'Seen in class' }, 'mark by hand'); sleep(1 + Math.random()) }
  post(t, '/attendance/sessions/close', { sessionId: id }, 'close a lesson')
}
/** Results are out: each visitor opens the home page and then the results (a student) or the child's page (a parent). */
export function results() {
  if (Math.random() < 0.6) { const s = ROLES.student.login(); page(s, '/', 'student home'); think(4); page(s, '/m/examinations/me', 'my results') } else { const p = ROLES.parent.login(); page(p, '/', 'parent home'); think(4); page(p, '/m/parents', 'my children') }
}
/** The last day for fees: families look at the account and report a transfer; the office records receipts and answers questions. */
export function family() {
  const i = any(D.n), s = `s${pad(i, 6)}`
  page(s, '/', 'student home'); think(); page(s, '/m/fees/me', 'my fees'); think()
}
export function office() {
  const o = ROLES.office.login(), id = D.ids[any(D.n) - 1]
  page(o, `/m/fees/student?studentId=${id}`, 'fee account of a student'); think(6)
  post(o, '/fees/payments', { studentId: id, termId: D.term, amount: '500', method: 'upi', reference: String(Date.now()).slice(-8) + pad(Math.floor(Math.random() * 1e4), 4), allowAdvance: true }, 'record a receipt'); think(4)
  if (Math.random() < 0.3) { page(o, '/m/fees/dues', 'fee dues'); think() }
}
/** Month end: the ledger's reports and exports, one after the other. */
const MONTH = [['/finance/reports/trial-balance?from=2026-04-01&to=2027-03-31', 'trial balance'], ['/finance/reports/income-expenditure?from=2026-04-01&to=2027-03-31', 'income and expenditure'], ['/finance/reports/balance-sheet?asOf=2026-12-26', 'balance sheet'], ['/finance/reports/day-book?from=2026-12-01&to=2026-12-31', 'day book'], ['/finance/reports/general-ledger?from=2026-12-01&to=2026-12-31&accountId=' + D.receivable, 'general ledger'], ['/fees/dues?termId=' + D.term, 'fee dues, all'], ['/fees/ledger?termId=' + D.term + '&studentId=' + D.ids[0], 'fee ledger'], ['/finance/reports/aging', 'aging'], ['/finance/reports/export.csv?report=trial-balance&from=2026-04-01&to=2027-03-31', 'export']]
export function monthEnd() { const o = ROLES.office.login(); for (const [p, n] of MONTH) { api(o, p, n); think(5) } }

/** Everybody starts the quiz within 20 seconds, saves an answer about every 20 seconds, then hands in. */
export function quiz() {
  const i = __VU, s = `s${pad(i, 6)}`, q = D.quizzes[Math.floor((i - 1) / 40) % D.quizzes.length]
  sleep(Math.random() * WARM)
  page(s, '/m/quizzes/me', 'my quizzes')
  const r = post(s, '/quizzes/attempts/start', { quizId: q }, 'start the quiz', true)
  if (r.status >= 300) return
  const id = r.json().id
  page(s, `/m/quizzes/take?quizId=${q}`, 'the question paper')
  const items = http.get(`${BASE}/api/v1/modules/quizzes/attempt?attemptId=${id}`, { headers: headers(s), responseType: 'text' }).json().questions
  const end = Date.now() + SECONDS * 1000, answers = {}
  // The form sends every answer given so far with each save, as the page does.
  for (let k = 0; Date.now() < end; k++) {
    const it = items[k % items.length], c = it.choices || []
    answers[it.itemId] = it.kind === 'numeric' ? k : it.kind === 'multiple' ? [c[k % c.length].id] : c.length ? c[k % c.length].id : 'an answer'
    post(s, '/quizzes/attempts/answers', { attemptId: id, answers }, 'save answers')
    sleep(15 + Math.random() * 30)
  }
  post(s, '/quizzes/attempts/submit', { attemptId: id }, 'hand in')
}
/** Each page alone, one after the other: the time without any other load. */
export function eachPage() { for (const r of Object.keys(ROLES)) for (const p of ROLES[r].pages) page(ROLES[r].login(), typeof p[1] === 'function' ? p[1]() : p[1], p[2]) }
/** Sign-in attempts from ONE address, as from a campus that shares one: how many get through? */
export function signIn() { record(http.get(`${BASE}/api/auth/csrf`), 'sign-in page'); record(http.post(`${BASE}/api/auth/signin/google`, {}, { headers: { origin: BASE }, redirects: 0 }), 'sign-in') }

export function handleSummary(data) {
  const out = { scene: SCENE, people: PEOPLE, rate: RATE, seconds: SECONDS, metrics: {} }
  for (const [k, v] of Object.entries(data.metrics)) out.metrics[k] = v.values
  return { [__ENV.OUT || '/data/summary.json']: JSON.stringify(out) }
}
