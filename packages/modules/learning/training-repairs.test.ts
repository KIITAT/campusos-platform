import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { cleanup, company } from './fixtures.test'
import { rows, today, type Co } from './training-fixtures.test'
import * as api from './api'

after(cleanup)

const code = (want: string) => (e: { code?: string }) => e.code === want

async function fire(c: Co, over: Record<string, unknown> = {}, group = 'all') {
  const { id } = await api.addTraining(c.actor('admin'), { title: 'Fire safety', body: 'Walk to the yard', finish: 'self', days: 14, ...over })
  await api.assign(c.actor('admin'), { trainingId: id, group, dueOn: await today(c, 14) })
  return id
}

test('the two manager pages stay quick with a few hundred people (NEW-2415)', async () => {
  const c = await company()
  await rows(`insert into hr_staff (institution_id, employee_code, name, designation, department, joined_on)
    select $1, 'Z' || g, 'Zed ' || lpad(g::text, 5, '0'), 'Helper', 'Kitchen', public.campusos_today() - 30 from generate_series(1, 300) g`, [c.id])
  let t = ''
  for (let i = 0; i < 5; i++) t = await fire(c)
  await rows('analyze hr_staff, users, learn_enrolments, learn_trainings')
  const began = Date.now()
  const list = await api.listTrainings(c.actor('admin'))
  const open = await api.openEntries(c.actor('admin'), t, 0)
  const took = Date.now() - began
  assert.deepEqual([list.length, list[0]!.people, open.total], [5, 313, 313])
  console.log('took', took)
  assert.ok(took < 6000, `${took} ms`)
})
