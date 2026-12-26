import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { authDb, institutionModules } from '@campusos/db'
import type { PluginSection } from '@campusos/module-framework'
import { classroom, cleanup, ownerClient } from '../learning/fixtures.test'
import { childOverview, type Actor } from './api'
import { pages } from './pages'

after(cleanup)

type Room = Awaited<ReturnType<typeof classroom>>

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)

/** The modules of the reproduction: nothing the portal read before is on. */
async function room(on: string[] = ['academic', 'notices', 'parents', 'learning']) {
  const r = await classroom()
  await authDb.insert(institutionModules).values(on.map((moduleId) => ({ institutionId: r.id, moduleId, enabled: true })))
  return r
}

async function post(r: Room, title: string, target = `offering:${r.offering}`, kind: 'homework' | 'diary' = 'homework') {
  const { createPost } = await import('@campusos/module-learning/api')
  const { id } = await createPost(r.actor(kind === 'diary' ? 'classTeacher' : 'teacher'), {
    target, kind, title, forDate: day(0), dueAt: kind === 'homework' ? `${day(1)}T17:00` : undefined, timeZone: 'UTC',
  })
  return id
}

const parent = (r: Room) => r.actor('parent') as Actor

async function open(r: Room, query = '') {
  const page = pages.find((p) => p.path === '/')!
  const data = await page.load(parent(r), new Request(`http://x.example/m/parents${query}`))
  return { data, sections: page.sections(data) }
}
const table = (sections: PluginSection[]) => sections.find((s) => s.kind === 'table' && s.title === 'Homework and diary') as
  Extract<PluginSection, { kind: 'table' }> | undefined
const saysNothing = (sections: PluginSection[]) => sections.some((s) => s.kind === 'note' && s.text.includes('has not enabled any of the modules'))

test("a guardian sees today's homework and diary of the child", async () => {
  const r = await room()
  const id = await post(r, 'Sums')
  await post(r, 'Read aloud', `section:${r.section}`, 'diary')
  const overview = await childOverview(parent(r), r.people.student.id)
  assert.deepEqual(overview.learning!.items.map((i) => i.title), ['Sums', 'Read aloud'])
  assert.equal(overview.learning!.more, false)
  assert.ok(overview.sections.includes('learning'))
  const { data, sections } = await open(r)
  assert.ok(!saysNothing(sections), 'the portal has something to show')
  const homework = table(sections)!
  assert.deepEqual(homework.columns.map((c) => c.key), ['title', 'due', 'state', 'subject'])
  assert.equal(homework.columns[0]!.href, '/m/learning/item?postId={postId}&studentId={studentId}')
  const rows = data[homework.rows] as { postId: string; studentId: string; state: string; due: string }[]
  assert.deepEqual(rows[0], { ...rows[0]!, postId: id, studentId: r.people.student.id, state: 'Not checked yet' })
  assert.equal(rows[1]!.due, `Diary, ${day(0)}`)
  // Directly under the child's name: the way to the material, then the homework.
  assert.equal(sections.findIndex((s) => s === homework), 2)
  assert.deepEqual(sections[1], { kind: 'links', links: [{ label: 'Material', href: `/m/learning/material?studentId=${r.people.student.id}` }] })
})

test('with learning off the section is null and absent', async () => {
  const r = await room(['academic', 'notices', 'parents'])
  const overview = await childOverview(parent(r), r.people.student.id)
  assert.equal(overview.learning, null)
  assert.ok(!overview.sections.includes('learning'))
  const { sections } = await open(r)
  assert.equal(table(sections), undefined)
  assert.ok(!JSON.stringify(sections).includes('/m/learning/material'), 'no link to material')
})

test("a guardian of two children sees each child's own class only", async () => {
  const r = await room()
  const owner = await ownerClient()
  let second: string
  try {
    const q = async (text: string, values: unknown[]) => (await owner.query(text, values)).rows[0]?.id as string
    second = await q(`insert into academic_sections (institution_id, program_id, label, admission_year, class_teacher_id) values ($1, $2, 'B', 2026, $3) returning id`, [r.id, r.program, r.people.classTeacher.id])
    await owner.query('update academic_section_members set section_id = $2 where user_id = $1', [r.people.classmate.id, second])
    await owner.query(`insert into parent_links (institution_id, parent_id, student_id, relation, verified_at) values ($1, $2, $3, 'mother', now())`, [r.id, r.people.parent.id, r.people.classmate.id])
  } finally {
    await owner.end()
  }
  await post(r, 'For section A')
  await post(r, 'For section B', `section:${second}`, 'diary')
  const titles = async (student: string) => (await childOverview(parent(r), student)).learning!.items.map((i) => i.title)
  assert.deepEqual(await titles(r.people.student.id), ['For section A'])
  assert.deepEqual(await titles(r.people.classmate.id), ['For section B'])
  // The link of a message opens that child.
  const { data } = await open(r, `?studentId=${r.people.classmate.id}`)
  assert.equal(data.studentId, r.people.classmate.id)
  assert.deepEqual((data.homework as { title: string }[]).map((i) => i.title), ['For section B'])
})

const GONE = "You no longer have access to that child's page."
const gone = (sections: PluginSection[]) => sections.findIndex((s) => s.kind === 'note' && s.text === GONE)

test("an old link to a child who is no longer linked says so, above the choice of children", async () => {
  const r = await room()
  const { sections } = await open(r, `?studentId=${r.people.classmate.id}`)
  assert.equal(gone(sections), 0)
  assert.equal(sections[1]!.kind, 'links')
  for (const query of ['', `?studentId=${r.people.student.id}`]) assert.equal(gone((await open(r, query)).sections), -1, query)
  const owner = await ownerClient()
  try {
    await owner.query('delete from parent_links where institution_id = $1', [r.id])
  } finally {
    await owner.end()
  }
  assert.equal(gone((await open(r, `?studentId=${r.people.student.id}`)).sections), 0, 'no child left')
})

test('a claim that still waits is not called lost access', async () => {
  const r = await room()
  const owner = await ownerClient()
  try {
    await owner.query('update parent_links set verified_at = null where institution_id = $1', [r.id])
  } finally {
    await owner.end()
  }
  assert.equal(gone((await open(r, `?studentId=${r.people.student.id}`)).sections), -1)
})

test('an unlinked parent gets not_your_child', async () => {
  const r = await room()
  await assert.rejects(childOverview(r.actor('unverified') as Actor, r.people.student.id), (e: { status?: number; code?: string }) => e.status === 403 && e.code === 'not_your_child')
})

test('the child page says when homework is left out', async () => {
  const r = await room()
  const id = await post(r, 'Sums')
  const owner = await ownerClient()
  try {
    await owner.query(`insert into learn_posts (institution_id, space_id, kind, title, for_date, time_zone)
      select institution_id, space_id, 'diary', 'Diary ' || n, current_date, 'UTC' from learn_posts, generate_series(1, 60) n where id = $1`, [id])
  } finally {
    await owner.end()
  }
  const { data, sections } = await open(r)
  assert.equal((data.homework as unknown[]).length, 60)
  assert.ok(sections.some((s) => s.kind === 'note' && s.text.includes('not shown')))
})

test("the child's page says where a hand-in stands and keeps unreturned feedback to the teacher", async () => {
  const { createPost, handIn, returnWork, submissionView } = await import('@campusos/module-learning/api')
  const r = await room()
  const { id } = await createPost(r.actor('teacher'), { target: `offering:${r.offering}`, kind: 'homework', title: 'Essay', forDate: day(0), dueAt: `${day(1)}T17:00`, timeZone: 'UTC', accepts: 'text' })
  const rows = async () => (await open(r)).data.homework as { state: string }[]
  assert.equal((await rows())[0]!.state, 'To hand in')
  const { id: work } = await handIn(r.actor('student'), { postId: id, body: 'Done' })
  assert.equal((await rows())[0]!.state, 'Handed in')
  const view = await submissionView(r.actor('teacher'), work)
  const seen = async () => JSON.stringify([await childOverview(parent(r), r.people.student.id), (await open(r)).data])
  assert.ok(!(await seen()).includes('Show your working'))
  await returnWork(r.actor('teacher'), { submissionId: work, handedInAt: view.handedInAt, feedback: 'Show your working', again: false })
  assert.equal((await rows())[0]!.state, 'Returned')
})
