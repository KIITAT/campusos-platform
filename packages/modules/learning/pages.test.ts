import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, test } from 'node:test'
import type { PluginActor, PluginForm, PluginSection } from '@campusos/module-framework'
import { classroom, cleanup, ownerClient, portalOn } from './fixtures.test'

after(cleanup)

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)

async function open(actor: PluginActor, path: string, query = '') {
  const { pages } = await import('./pages')
  const page = pages.find((p) => p.path === path)!
  assert.ok(page.roles.includes(actor.role), `${actor.role} may not open ${path}`)
  const data = await page.load(actor, new Request(`http://x.example/m/learning${path}${query}`))
  return page.sections(data)
}
const forms = (sections: PluginSection[]) => sections.filter((s): s is PluginForm => s.kind === 'form')
const changing = (sections: PluginSection[]) => forms(sections).filter((f) => f.method !== 'GET').map((f) => f.title ?? f.submit)

async function posted() {
  const { createPost } = await import('./api')
  const r = await classroom()
  await portalOn(r.id)
  const { id } = await createPost(r.actor('teacher'), { target: `offering:${r.offering}`, kind: 'homework', title: 'Sums', body: 'Page 4', link: 'https://a.example/x', forDate: day(0), dueAt: `${day(1)}T17:00`, timeZone: 'Europe/Paris' })
  return { r, id }
}

test('every page loads for each of its roles', async () => {
  await import('./plugin')
  const { r, id } = await posted()
  for (const who of ['teacher', 'stranger', 'admin', 'classTeacher'] as const) assert.ok((await open(r.actor(who), '/')).length > 0, who)
  assert.deepEqual(changing(await open(r.actor('stranger'), '/')), [])
  for (const who of ['teacher', 'student', 'parent'] as const) assert.ok((await open(r.actor(who), '/item', `?postId=${id}`)).length > 0, who)
  assert.ok((await open(r.actor('student'), '/me')).length > 0)
  const staff = await open(r.actor('teacher'), '/item', `?postId=${id}`)
  assert.deepEqual(changing(staff), ['Who did it', 'Correct', 'Withdraw'])
  const guardian = JSON.stringify(await open(r.actor('parent'), '/item', `?postId=${id}&studentId=${r.people.student.id}`))
  assert.ok(guardian.includes('Not checked yet') && guardian.includes(`/api/v1/modules/learning/link?postId=${id}`) && guardian.includes('Open a.example'), guardian)
})

test('the ticks grid shows 200 students at a time', async () => {
  const { r, id } = await posted()
  const owner = await ownerClient()
  try {
    await owner.query(`with made as (insert into users (id, institution_id, role, email, name)
        select gen_random_uuid()::text, $1, 'student', 'x' || n || '@' || $2 || '.test', 'Zed ' || lpad(n::text, 3, '0') from generate_series(1, 258) n returning id)
      insert into academic_section_members (institution_id, section_id, user_id) select $1, $3, id from made`, [r.id, r.slug, r.section])
  } finally {
    await owner.end()
  }
  const { pages } = await import('./pages')
  const item = pages.find((p) => p.path === '/item')!
  for (const [from, rows] of [['', 200], ['&from=200', 60]] as const) {
    const data = await item.load(r.actor('teacher'), new Request(`http://x.example/m/learning/item?postId=${id}${from}`))
    assert.equal((data.tickRows as unknown[]).length, rows)
    const links = item.sections(data).find((s) => s.kind === 'links' && s.title === 'Students')
    assert.ok(links?.kind === 'links')
    assert.deepEqual(links.links.map((l) => l.label), ['1 to 200', '201 to 260'])
  }
})

test('a teacher with one class sees the form at once', async () => {
  const r = await classroom()
  const sections = await open(r.actor('teacher'), '/')
  assert.deepEqual(changing(sections), ['New homework', 'New diary entry'])
  const homework = forms(sections).find((f) => f.title === 'New homework')!
  assert.deepEqual(homework.fields.filter((f) => f.kind !== 'hidden').map((f) => f.name), ['title', 'body', 'dueAt', 'accepts', 'cutoffAt', 'link', 'forDate', 'timeZone'])
  assert.equal(homework.fields.find((f) => f.name === 'dueAt')!.hint, 'After now, not before the lesson day, within a year.')
  assert.equal(homework.fields.find((f) => f.name === 'target')!.value, `offering:${r.offering}`)
  // No post yet in this institution: the zone and the day are left to the teacher.
  assert.equal(homework.fields.find((f) => f.name === 'timeZone')!.value, '')
  assert.equal(homework.fields.find((f) => f.name === 'forDate')!.value, '')
  assert.deepEqual(changing(await open(r.actor('classTeacher'), '/')), [], 'with two classes one is chosen first')
})

test('the student page never offers a form that changes anything', async () => {
  const { r, id } = await posted()
  for (const who of ['student', 'parent'] as const) assert.deepEqual(changing(await open(r.actor(who), '/item', `?postId=${id}`)), [], who)
  assert.deepEqual(changing(await open(r.actor('student'), '/me')), [])
})

test('no page names a fixed zone', () => {
  assert.ok(!readFileSync(new URL('./pages.ts', import.meta.url), 'utf8').includes('Asia/'))
})

const columns = (sections: PluginSection[]) => {
  const table = sections.find((x) => x.kind === 'table') as { columns: { key: string }[] }
  return table.columns.map((c) => c.key)
}

test('on a phone the due time and the choice come first', async () => {
  const { r, id } = await posted()
  assert.deepEqual(columns(await open(r.actor('student'), '/me')), ['title', 'state', 'due', 'subject'])
  const grid = forms(await open(r.actor('teacher'), '/item', `?postId=${id}`)).find((f) => f.title === 'Who did it')!
  const shown = (grid.fields.find((f) => f.name === 'rows') as unknown as { columns: { name: string; kind?: string }[] }).columns.filter((c) => c.kind !== 'hidden')
  assert.deepEqual(shown.map((c) => c.name), ['state', 'studentName'])
})

test('a diary row shows its day, and the list says when rows are left out', async () => {
  const { createPost } = await import('./api')
  const { r, id } = await posted()
  await createPost(r.actor('classTeacher'), { target: `section:${r.section}`, kind: 'diary', title: 'Read aloud', forDate: day(0), timeZone: 'UTC' })
  const { pages } = await import('./pages')
  const me = pages.find((p) => p.path === '/me')!
  const load = () => me.load(r.actor('student'), new Request('http://x.example/m/learning/me'))
  const before = await load()
  assert.deepEqual((before.items as { due: string }[]).map((i) => i.due)[1], `Diary, ${day(0)}`)
  assert.ok(!me.sections(before).some((x) => x.kind === 'note'))
  const owner = await ownerClient()
  try {
    await owner.query(`insert into learn_posts (institution_id, space_id, kind, title, for_date, time_zone)
      select institution_id, space_id, 'diary', 'Diary ' || n, current_date, 'UTC' from learn_posts, generate_series(1, 60) n where id = $1`, [id])
  } finally {
    await owner.end()
  }
  assert.ok(me.sections(await load()).some((x) => x.kind === 'note' && x.text.includes('not shown')))
})

test('a page asks nobody to narrow by a filter it does not have', () => {
  assert.ok(!readFileSync(new URL('./pages.ts', import.meta.url), 'utf8').includes('narrow by term'))
})

async function handedIn() {
  const { createPost, handIn } = await import('./api')
  const r = await classroom()
  await portalOn(r.id)
  const { id } = await createPost(r.actor('teacher'), { target: `offering:${r.offering}`, kind: 'homework', title: 'Essay', forDate: day(0), dueAt: `${day(1)}T17:00`, timeZone: 'UTC', accepts: 'text' })
  const first = await handIn(r.actor('classmate'), { postId: id, body: 'Classmate words' })
  const second = await handIn(r.actor('student'), { postId: id, body: 'Student words' })
  return { r, id, first: first.id, second: second.id }
}
const text = (sections: PluginSection[]) => JSON.stringify(sections)

test('each hand-in page loads for its roles', async () => {
  const { r, id, second } = await handedIn()
  const mine = await open(r.actor('student'), '/item', `?postId=${id}`)
  assert.deepEqual(changing(mine), ['Hand in'])
  const form = forms(mine)[0]!
  assert.equal(form.path, '/submissions')
  assert.equal(form.fields.find((f) => f.name === 'body')!.value, 'Student words')
  const staff = await open(r.actor('teacher'), '/item', `?postId=${id}`)
  assert.deepEqual(changing(staff), ['More time', 'Who did it', 'Correct', 'Withdraw'])
  assert.ok(staff.some((s) => s.kind === 'table' && s.title === 'Hand-ins'))
  const work = await open(r.actor('teacher'), '/work', `?submissionId=${second}`)
  assert.deepEqual(changing(work), ['Return'])
  assert.ok(text(work).includes('Student words'))
  const correct = forms(staff).find((f) => f.title === 'Correct')!
  assert.equal(correct.fields.find((f) => f.name === 'accepts')!.value, 'text')
})

test('Next hand-in walks through all and ends', async () => {
  const { r, first, second } = await handedIn()
  const next = async (id: string) => /\/m\/learning\/work\?submissionId=([0-9a-f-]{36})/.exec(text(await open(r.actor('teacher'), '/work', `?submissionId=${id}`)))?.[1]
  assert.equal(await next(first), second)
  assert.equal(await next(second), undefined)
  const { returnWork, submissionView } = await import('./api')
  const view = await submissionView(r.actor('teacher'), second)
  await returnWork(r.actor('teacher'), { submissionId: second, handedInAt: view.handedInAt, again: false })
  assert.equal(await next(second), first)
  assert.deepEqual(changing(await open(r.actor('teacher'), '/work', `?submissionId=${second}`)), [], 'nothing left to do with a returned one')
})

test('a guardian sees the state and the returned feedback and no form', async () => {
  const { r, id, second } = await handedIn()
  const { returnWork, submissionView } = await import('./api')
  const view = await submissionView(r.actor('teacher'), second)
  await returnWork(r.actor('teacher'), { submissionId: second, handedInAt: view.handedInAt, feedback: 'Show your working', again: true })
  const seen = await open(r.actor('parent'), '/item', `?postId=${id}&studentId=${r.people.student.id}`)
  assert.deepEqual(changing(seen), [])
  for (const words of ['Returned, try again', 'Show your working', 'Student words']) assert.ok(text(seen).includes(words), words)
  assert.ok(!text(seen).includes('Classmate words'))
  const mine = await open(r.actor('student'), '/item', `?postId=${id}`)
  assert.deepEqual(changing(mine), ['Hand in'])
  assert.equal(forms(mine)[0]!.fields.find((f) => f.name === 'body')!.value, 'Student words')
})

test('the two boxes say how long a text may be (NEW-2228)', async () => {
  const { r, id, second } = await handedIn()
  const box = async (who: 'student' | 'teacher', path: string, query: string, name: string) =>
    forms(await open(r.actor(who), path, query)).flatMap((f) => f.fields).find((f) => f.name === name)!
  assert.equal((await box('student', '/item', `?postId=${id}`, 'body')).hint, 'At most 10,000 characters.')
  assert.equal((await box('teacher', '/work', `?submissionId=${second}`, 'feedback')).hint, 'At most 4,000 characters.')
})

test('both pages keep the earlier attempts and their feedback under the newest (NEW-2230)', async () => {
  const { r, id, second } = await handedIn()
  const { handIn, postView, returnWork, submissionView } = await import('./api')
  const view = await submissionView(r.actor('teacher'), second)
  await returnWork(r.actor('teacher'), { submissionId: second, handedInAt: view.handedInAt, feedback: 'Look at paragraph 2', again: true })
  const seen = (await postView(r.actor('student'), id)).work!
  const { id: newest } = await handIn(r.actor('student'), { postId: id, body: 'Improved words', handedInAt: seen.handedInAt, attempt: 2 })
  for (const [who, path, query] of [
    ['student', '/item', `?postId=${id}`],
    ['parent', '/item', `?postId=${id}&studentId=${r.people.student.id}`],
    ['teacher', '/work', `?submissionId=${newest}`],
  ] as const) {
    const sections = await open(r.actor(who), path, query)
    const all = text(sections)
    for (const words of ['Improved words', 'Student words', 'Look at paragraph 2', 'Attempt 1']) assert.ok(all.includes(words), `${who}: ${words}`)
    assert.ok(!all.includes('Classmate words'), who)
    const form = sections.findIndex((s) => s.kind === 'form' && s.method !== 'GET')
    const earlier = sections.findIndex((s) => s.kind === 'prose' && s.text === 'Student words')
    assert.ok(form === -1 || earlier > form, `${who}: the earlier attempt stands under the form`)
  }
})

test("a pupil's page reads no classmate's text, and the teacher's list reads none at all (NEW-2235)", async () => {
  const { r, id } = await handedIn()
  const { createRequire } = await import('node:module')
  const { Client } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as { Client: { prototype: { query: (...a: unknown[]) => unknown } } }
  const read: string[] = []
  const real = Client.prototype.query
  Client.prototype.query = function (this: unknown, ...args: unknown[]) {
    const out = real.apply(this as never, args as never)
    if (out instanceof Promise) void out.then((res) => read.push(JSON.stringify((res as { rows?: unknown }).rows ?? '')), () => {})
    return out
  }
  try {
    await open(r.actor('student'), '/item', `?postId=${id}`)
    await open(r.actor('parent'), '/item', `?postId=${id}&studentId=${r.people.student.id}`)
    assert.ok(read.join().includes('Student words'), 'the capture works')
    assert.ok(!read.join().includes('Classmate words'), "a pupil's page read the classmate's text")
    read.length = 0
    await open(r.actor('teacher'), '/item', `?postId=${id}`)
    assert.ok(!/(Classmate|Student) words/.test(read.join()), "the teacher's list read the texts")
  } finally {
    Client.prototype.query = real
  }
})

test('the box warns that replacing counts as late, only once the due time has passed (NEW-2232)', async () => {
  const { r, id } = await handedIn()
  const note = async () => forms(await open(r.actor('student'), '/item', `?postId=${id}`))[0]!.note
  const due = async (sql: string) => {
    const owner = await ownerClient()
    try {
      await owner.query('set session_replication_role = replica')
      await owner.query(`update learn_posts set due_at = ${sql} where id = $1`, [id])
    } finally {
      await owner.end()
    }
  }
  const seconds = new Date().getSeconds()
  if (seconds > 56) await new Promise((resolve) => setTimeout(resolve, (61 - seconds) * 1000))
  assert.equal(await note(), undefined)
  await due(`date_trunc('minute', now())`)
  assert.equal(await note(), undefined, 'within the due minute')
  await due(`date_trunc('minute', now()) - interval '1 minute'`)
  assert.equal(await note(), 'If you replace your work now, it counts as late.')
  const { grantExtension } = await import('./api')
  const { localInput } = await import('./api/time')
  await grantExtension(r.actor('teacher'), { postId: id, studentId: r.people.student.id, dueAt: localInput(new Date(Date.now() + 3_600_000), 'UTC'), reason: 'was in hospital' })
  assert.equal(await note(), undefined, 'the pupil has more time')
})

test("the first post of an institution is offered the server's time zone, and no other guess (NEW-2237)", async () => {
  const zone = async () => {
    const r = await classroom()
    return forms(await open(r.actor('teacher'), '/')).find((f) => f.title === 'New homework')!.fields.find((f) => f.name === 'timeZone')!.value
  }
  const before = process.env.CAMPUSOS_TIME_ZONE
  try {
    delete process.env.CAMPUSOS_TIME_ZONE
    assert.equal(await zone(), '')
    process.env.CAMPUSOS_TIME_ZONE = 'Mars/Olympus'
    assert.equal(await zone(), '')
    process.env.CAMPUSOS_TIME_ZONE = 'Europe/Paris'
    assert.equal(await zone(), 'Europe/Paris')
  } finally {
    if (before === undefined) delete process.env.CAMPUSOS_TIME_ZONE
    else process.env.CAMPUSOS_TIME_ZONE = before
  }
})

test('the note on withdrawn homework says that handed-in work stays readable (NEW-2238)', async () => {
  const { r, id } = await handedIn()
  const { withdrawPost } = await import('./api')
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'set by mistake' })
  assert.ok(text(await open(r.actor('teacher'), '/item', `?postId=${id}`)).includes('Those who handed in still see their own work.'))
})

test('only the forms with written text ask the host to keep what was typed (NEW-2228)', async () => {
  const { r, id, second } = await handedIn()
  const kept = async (who: 'student' | 'teacher', path: string, query = '') =>
    forms(await open(r.actor(who), path, query)).filter((f) => f.keepTyped).map((f) => f.title)
  assert.deepEqual(await kept('student', '/item', `?postId=${id}`), ['Hand in'])
  assert.deepEqual(await kept('teacher', '/work', `?submissionId=${second}`), ['Return'])
  assert.deepEqual(await kept('teacher', '/item', `?postId=${id}`), ['Correct'])
  assert.deepEqual(await kept('teacher', '/', `?target=offering:${r.offering}`), ['New homework', 'New diary entry'])
})

/** Files on: `documents`, space from the operator and the institution's switch. */
async function filesOnFor(institutionId: string, teacher = true, quota = 2048) {
  const owner = await ownerClient()
  try {
    await owner.query(`insert into institution_modules (institution_id, module_id, enabled) values ($1, 'documents', true) on conflict do nothing`, [institutionId])
    await owner.query(`insert into learn_settings (institution_id, teacher_files, file_quota_mb) values ($1, $2, $3)
      on conflict (institution_id) do update set teacher_files = excluded.teacher_files, file_quota_mb = excluded.file_quota_mb`, [institutionId, teacher, quota])
  } finally {
    await owner.end()
  }
}
const sheet = { name: 'sheet.pdf', type: 'application/pdf', size: 9, base64: Buffer.from('%PDF-1.4\n').toString('base64') }
const links = (sections: PluginSection[]) => sections.flatMap((s) => (s.kind === 'links' ? s.links.map((l) => l.label) : []))

test('the file forms are there only when files are on; a student has the download and no form', async () => {
  const { addFile, withdrawPost } = await import('./api')
  const { r, id } = await posted()
  const item = (who: 'teacher' | 'student' | 'parent' | 'admin') => open(r.actor(who), '/item', `?postId=${id}`)
  assert.ok(!changing(await item('teacher')).includes('Add a file'))
  await filesOnFor(r.id)
  assert.ok(changing(await item('teacher')).includes('Add a file'))
  const add = forms(await item('teacher')).find((f) => f.title === 'Add a file')!
  assert.deepEqual([add.path, add.placement, add.fields.map((f) => f.kind)], ['/files', 'action', ['hidden', 'file']])
  const { id: fileId } = await addFile(r.actor('teacher'), { postId: id, file: sheet })
  assert.ok(changing(await item('teacher')).includes('Remove the file') && !changing(await item('teacher')).includes('Add a file'))
  for (const who of ['student', 'parent'] as const) {
    const seen = await item(who)
    assert.ok(links(seen).includes('Download sheet.pdf'), who)
    assert.ok(JSON.stringify(seen).includes(`/api/v1/modules/learning/file?fileId=${fileId}`), who)
    assert.ok(!changing(seen).some((t) => /file/i.test(t)), who)
  }
  await filesOnFor(r.id, false)
  assert.ok(links(await item('student')).includes('Download sheet.pdf'), 'switched off keeps what is there')
  // Switched off or withdrawn, the teacher can still take the file away and can add none (NEW-2535).
  const fileForms = async () => changing(await item('teacher')).filter((t) => /file/i.test(t))
  assert.deepEqual(await fileForms(), ['Remove the file'])
  await filesOnFor(r.id)
  await withdrawPost(r.actor('teacher'), { postId: id, reason: 'Set by mistake' })
  assert.deepEqual(await fileForms(), ['Remove the file'])
  assert.ok(!links(await item('student').catch(() => [])).some((l) => l.startsWith('Download')))
})

test('the page Files loads for an administrator, and the space form is only for the operator', async () => {
  const { addFile } = await import('./api')
  const { r, id } = await posted()
  const operator = { ...r.actor('admin'), role: 'super_admin' as const }
  const text = async (actor: PluginActor) => JSON.stringify(await open(actor, '/files'))
  assert.ok((await text(r.actor('admin'))).includes('Files need the Documents module.') && (await text(r.actor('admin'))).includes('no file space yet'))
  assert.deepEqual(changing(await open(r.actor('admin'), '/files')), ['Teachers may add files'])
  assert.deepEqual(changing(await open(operator, '/files')), ['Teachers may add files', 'Space'])
  const space = forms(await open(operator, '/files')).find((f) => f.title === 'Space')!
  assert.deepEqual(space.fields.map((f) => [f.name, f.value]), [['quotaMb', '2048'], ['backups', 'no']])
  await filesOnFor(r.id, true, 100)
  assert.ok((await text(r.actor('admin'))).includes('No files yet.'))
  await addFile(r.actor('teacher'), { postId: id, file: sheet })
  const page = await open(r.actor('admin'), '/files')
  const figures = page.find((s) => s.kind === 'figures')!
  assert.deepEqual(figures.kind === 'figures' && figures.figures.map((f) => f.value), ['100 MB', '1 MB', '1'])
  const { pages } = await import('./pages')
  const data = await pages.find((p) => p.path === '/files')!.load(r.actor('admin'), new Request('http://x.example/m/learning/files'))
  assert.deepEqual((data.largest as { name: string }[]).map((f) => f.name), ['sheet.pdf'])
  assert.ok(!(await text(r.actor('admin'))).includes('four fifths'))
})

/** A class with a unit, a page and a link, and an empty unit (P2-39 e). */
async function material() {
  const { addUnit, addItem } = await import('./api')
  const r = await classroom()
  await portalOn(r.id)
  const target = `offering:${r.offering}`
  const { id: unitId } = await addUnit(r.actor('teacher'), { target, title: 'Week 1' })
  const { id: empty } = await addUnit(r.actor('teacher'), { target, title: 'Week 2' })
  const { id: page } = await addItem(r.actor('teacher'), { unitId, kind: 'page', title: 'Notes', body: 'Halves and quarters' })
  const { id: link } = await addItem(r.actor('teacher'), { unitId, kind: 'link', title: 'Video', link: 'https://a.example/v' })
  return { r, target, unitId, empty, page, link, child: r.people.student.id }
}
const loaded = async (actor: PluginActor, path: string, query: string) => {
  const { pages } = await import('./pages')
  return pages.find((p) => p.path === path)!.load(actor, new Request(`http://x.example/m/learning${path}${query}`))
}

test('every material page loads for each of its roles', async () => {
  const { r, target, unitId, empty, page, child } = await material()
  const q = `?target=${target}`
  for (const who of ['teacher', 'admin', 'classTeacher', 'head'] as const) {
    assert.deepEqual(changing(await open(r.actor(who), '/material', q)), ['New unit', 'New page', 'New link'], who)
    assert.deepEqual(changing(await open(r.actor(who), '/material/unit', `?unitId=${unitId}`)), ['Change', 'Remove'], who)
    assert.deepEqual(changing(await open(r.actor(who), '/material/item', `?itemId=${page}`)), ['Change', 'Remove'], who)
  }
  const staff = await open(r.actor('teacher'), '/material', q)
  assert.deepEqual(columns(staff), ['unit', 'title', 'kind', 'read'])
  const rows = (await loaded(r.actor('teacher'), '/material', q)).rows as { unit: string; title: string; kind: string; read: string }[]
  assert.deepEqual(rows.map((x) => [x.unit, x.title, x.kind, x.read]), [['Week 1', 'Notes', 'Page', '0 of 2'], ['Week 1', 'Video', 'Link', '0 of 2'], ['Week 2', '', '', '']])
  assert.ok(JSON.stringify(staff).includes(`/m/learning/material/unit?unitId=${empty}`))
  // An empty unit's row links nowhere.
  const table = staff.find((x) => x.kind === 'table') as { columns: { href?: string }[] }
  assert.equal(table.columns[1]!.href, '{itemHref}')
  assert.equal(((await loaded(r.actor('teacher'), '/material', q)).rows as { itemHref: string }[]).at(-1)!.itemHref, '')
  // The note on a unit and the hints of the plan.
  assert.ok(JSON.stringify(await open(r.actor('teacher'), '/material/unit', `?unitId=${unitId}`)).includes('This cannot be undone.'))
  for (const who of ['student', 'parent'] as const) {
    const query = who === 'parent' ? `&studentId=${child}` : ''
    const seen = await open(r.actor(who), '/material', q + query)
    assert.deepEqual(columns(seen), ['unit', 'title', 'kind', 'state'], who)
    assert.ok(!JSON.stringify(seen).includes('/material/unit'), who)
  }
  const { pages } = await import('./pages')
  assert.deepEqual(pages.find((p) => p.path === '/material/unit')!.roles.includes('student'), false)
  assert.ok((await open(r.actor('stranger'), '/material')).length > 0)
})

test('a guardian sees no form that changes anything, and the way out keeps the child', async () => {
  const { r, target, page, link, child } = await material()
  const list = await open(r.actor('parent'), '/material', `?studentId=${child}`)
  assert.deepEqual(changing(list), [])
  // One class only: it is chosen.
  assert.deepEqual((await loaded(r.actor('parent'), '/material', `?studentId=${child}`)).target, target)
  const rows = (await loaded(r.actor('parent'), '/material', `?studentId=${child}`)).rows as { itemHref: string }[]
  assert.equal(rows[0]!.itemHref, `/m/learning/material/item?itemId=${page}&studentId=${child}`)
  assert.deepEqual(changing(await open(r.actor('parent'), '/material/item', `?itemId=${page}&studentId=${child}`)), [])
  const one = JSON.stringify(await open(r.actor('parent'), '/material/item', `?itemId=${link}&studentId=${child}`))
  assert.ok(one.includes(`/api/v1/modules/learning/material/link?itemId=${link}&studentId=${child}`) && one.includes('Open a.example'), one)
  // From the menu, with no child named: the way in is the child's page.
  assert.ok(JSON.stringify(await open(r.actor('parent'), '/material')).includes('Open this from your child'))
})

test('a student sees one button and no names', async () => {
  const { r, target, page } = await material()
  const { confirmRead, changeItem } = await import('./api')
  const item = () => open(r.actor('student'), '/material/item', `?itemId=${page}`)
  const before = await item()
  assert.deepEqual(changing(before), ['I have read this'])
  assert.deepEqual(forms(before)[0]!.fields.map((f) => f.kind), ['hidden', 'hidden'])
  assert.ok(!JSON.stringify(before).includes('classmate'))
  await confirmRead(r.actor('student'), { itemId: page, revision: 1 })
  assert.deepEqual(changing(await item()), [])
  assert.ok(JSON.stringify(await item()).includes('"Read"'))
  await changeItem(r.actor('teacher'), { itemId: page, revision: 1, title: 'Notes', body: 'Thirds', position: 1 })
  const after = await item()
  assert.deepEqual(changing(after), ['I have read this'])
  assert.ok(JSON.stringify(after).includes('Read, changed since'))
  assert.ok(!JSON.stringify(await open(r.actor('student'), '/material', `?target=${target}`)).includes('Week 2'), 'an empty unit is not shown')
})

test('a class with nothing says so to each reader', async () => {
  const r = await classroom()
  const q = `?target=offering:${r.offering}`
  assert.ok(JSON.stringify(await open(r.actor('teacher'), '/material', q)).includes('Nothing here yet. Start with a unit.'))
  assert.deepEqual(changing(await open(r.actor('teacher'), '/material', q)), ['New unit'], 'no unit to put a page in yet')
  assert.ok(JSON.stringify(await open(r.actor('student'), '/material', q)).includes('None of your classes has material yet.'))
  const { addUnit } = await import('./api')
  await addUnit(r.actor('teacher'), { target: `offering:${r.offering}`, title: 'Week 1' })
  assert.ok(JSON.stringify(await open(r.actor('student'), '/material', q)).includes('Your teacher has not put anything here yet.'))
})

test('an administrator is told that the list of classes is cut, and a guardian whose child it is about (NEW-2540)', async () => {
  const r = await classroom()
  await portalOn(r.id)
  const note = async (actor: PluginActor, query = '') => (await open(actor, '/material', query)).flatMap((s) => (s.kind === 'note' ? [s.text] : []))
  assert.deepEqual(await note(r.actor('parent'), `?studentId=${r.people.student.id}`), ['Your child\u2019s classes have no material yet.'])
  assert.deepEqual(await note(r.actor('student')), ['None of your classes has material yet.'])
  assert.deepEqual(await note(r.actor('admin')), [])
  const owner = await ownerClient()
  try {
    await owner.query(`insert into academic_sections (institution_id, program_id, label, admission_year)
      select $1, $2, 'S' || n, 2026 from generate_series(1, 320) n`, [r.id, r.program])
  } finally {
    await owner.end()
  }
  assert.deepEqual(await note(r.actor('admin')), ['Showing 300 classes. Open any other from its teacher\u2019s account.'])
})
