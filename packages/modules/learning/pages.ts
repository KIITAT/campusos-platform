import { param, requiredParam, TEACHING, type PluginActor, type PluginField, type PluginPage, type PluginSection } from '@campusos/module-framework'
import { withTenant } from '@campusos/db'
import { classList, classPosts, isAdmin, postView, studentPosts, tenantOf, zoneChoices, zoneFor, listRow, tickWord, WORDS, submissionView, type Choice, type PostView, type StaffPost, type SubmissionView, type Work } from './api'
import { localInput } from './api/time'
import { sql } from 'drizzle-orm'
import { trainingPages } from './training-pages'

const PAGE = 200
const KIND_WORDS = { homework: 'Homework', diary: 'Diary' }

const today = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const hidden = (name: string, value: string): PluginField => ({ name, label: '', kind: 'hidden', value })

/** Is work handed in here, and until when at the latest. */
const handInFields = (accepts = 'none', cutoffAt = ''): PluginField[] => [
  { name: 'accepts', label: 'Hand in here', kind: 'select', options: [{ value: 'none', label: 'No' }, { value: 'text', label: 'As text' }], value: accepts },
  { name: 'cutoffAt', label: 'Last time to hand in', kind: 'datetime', optional: true, value: cutoffAt, hint: 'Empty: late work is taken and marked late. Once set it can only move later or be removed.' },
]

/** What a new post is written with, in the order a teacher fills it. */
function newFields(kind: 'homework' | 'diary', target: string, zone: string): PluginField[] {
  return [
    hidden('target', target),
    hidden('kind', kind),
    { name: 'title', label: 'Title' },
    { name: 'body', label: kind === 'homework' ? 'What to do' : 'What was done', kind: 'textarea', rows: 4, optional: true },
    ...(kind === 'homework' ? [{ name: 'dueAt', label: 'Due', kind: 'datetime' as const, hint: 'After now, not before the lesson day, within a year.' }, ...handInFields()] : []),
    { name: 'link', label: 'Link', optional: true, hint: 'Starts with https://' },
    { name: 'forDate', label: 'Lesson day', kind: 'date', value: zone ? today(zone) : '', hint: 'Within a year of today.' },
    { name: 'timeZone', label: 'Time zone', kind: 'select', options: 'zones', value: zone },
  ]
}

const home: PluginPage = {
  path: '/',
  title: 'Homework',
  menu: 'Homework',
  roles: [...TEACHING],
  async load(actor, req) {
    const { choices, more } = await classList(actor)
    const target = param(req, 'target') || (choices.length === 1 ? choices[0]!.value : '')
    const posts = target ? await classPosts(actor, target) : []
    const { zones, zone, classes } = await withTenant(tenantOf(actor), async (tx) => ({
      zones: await zoneChoices(tx),
      zone: (await zoneFor(tx, actor)) ?? '',
      classes: choices.length > 0 || (await tx.execute(sql`select 1 from academic_sections limit 1`)).rows.length > 0,
    }))
    return {
      noClass: !classes,
      admin: isAdmin(actor.role),
      classes: choices,
      more,
      target,
      zone,
      zones,
      posts: posts.map((p: StaffPost) => ({ ...p, kindWord: KIND_WORDS[p.kind], title: p.withdrawn ? `${p.title} (withdrawn)` : p.title })),
    }
  },
  sections(data) {
    const choices = data.classes as Choice[]
    const target = data.target as string
    if (data.noClass) {
      return [
        { kind: 'note', text: 'There is no class here. Staff training is under Training.' },
        { kind: 'links', links: [{ label: 'Training', href: data.admin ? '/m/learning/training/manage' : '/m/learning/training' }] },
      ]
    }
    if (choices.length === 0) return [{ kind: 'note', text: 'You have no class to post to.' }]
    const sections: PluginSection[] = [
      { kind: 'form', method: 'GET', path: '/', submit: 'Show', fields: [{ name: 'target', label: 'Class', kind: 'select', options: 'classes', value: target || undefined }] },
    ]
    if (data.more) sections.push({ kind: 'note', text: 'Showing 300 classes. Open any other from its teacher\u2019s account.' })
    if (!target) return sections
    sections.push({
      kind: 'table',
      title: 'Homework and diary',
      rows: 'posts',
      empty: 'Nothing posted for this class yet.',
      columns: [
        { key: 'forDate', label: 'Lesson day', kind: 'date' },
        { key: 'kindWord', label: 'Kind' },
        { key: 'title', label: 'Title', href: '/m/learning/item?postId={postId}' },
        { key: 'dueText', label: 'Due' },
        { key: 'done', label: 'Done' },
        { key: 'notDone', label: 'Not done' },
      ],
    })
    for (const [kind, title] of [['homework', 'New homework'], ['diary', 'New diary entry']] as const) {
      sections.push({ kind: 'form', title, submit: 'Post', path: '/posts', placement: 'action', keepTyped: true, fields: newFields(kind, target, data.zone as string) })
    }
    return sections
  },
}

const item: PluginPage = {
  path: '/item',
  title: 'Homework or diary entry',
  roles: [...TEACHING, 'student', 'parent'],
  async load(actor, req) {
    const post = await postView(actor, requiredParam(req, 'postId'), param(req, 'studentId') || undefined)
    const roster = post.roster ?? []
    const asked = Number(param(req, 'from') ?? 0)
    const from = Number.isInteger(asked) && asked > 0 && asked < roster.length ? asked : 0
    return {
      post,
      from,
      tickRows: roster.slice(from, from + PAGE).map((p) => ({ studentId: p.studentId, wasState: p.state ?? '', studentName: p.studentName, state: p.state ?? '' })),
      students: roster.length,
      works: (post.works ?? []).map((w) => ({
        ...w,
        studentName: w.leftClass ? `${w.studentName} (left the class)` : w.studentName,
        workHref: w.submissionId ? `/m/learning/work?submissionId=${w.submissionId}` : '',
        lateWord: w.late ? 'Late' : '',
      })),
    }
  },
  sections(data) {
    const post = data.post as PostView
    const staff = post.roster !== undefined
    const sections: PluginSection[] = []
    if (post.withdrawn) {
      const gone = post.accepts === 'none' ? 'Withdrawn. Students and guardians no longer see this.' : 'Withdrawn. Students and guardians no longer see this. Those who handed in still see their own work.'
      sections.push({ kind: 'note', tone: 'warn', text: staff ? gone : 'The teacher withdrew this. The work handed in is kept here.' })
    }
    sections.push({ kind: 'prose', title: post.title, text: post.body })
    sections.push({
      kind: 'figures',
      figures: [
        { label: 'Subject', value: post.subject },
        { label: 'Lesson day', value: post.forDate },
        ...(post.kind === 'homework' ? [{ label: 'Due', value: post.dueText }] : []),
        ...(post.kind === 'homework' && post.mine !== undefined ? [{ label: 'Checked', value: tickWord(post.mine) }] : []),
        ...(post.status ? [{ label: 'Hand-in', value: post.status }] : []),
      ],
    })
    if (post.kind === 'homework' && post.chooseChild) sections.push({ kind: 'note', text: 'Open this from your child\u2019s page to see the tick.' })
    if (post.linkHost) {
      sections.push({ kind: 'links', links: [{ label: `Open ${post.linkHost}`, href: `/api/v1/modules/learning/link?postId=${post.postId}` }] })
    }
    if (!staff) return [...sections, ...ownWork(post)]
    if (post.accepts !== 'none') {
      sections.push({
        kind: 'table',
        title: 'Hand-ins',
        rows: 'works',
        empty: 'No pupil is in this class.',
        columns: [
          { key: 'studentName', label: 'Student', href: '{workHref}' },
          { key: 'state', label: 'State' },
          { key: 'handedText', label: 'Handed in' },
          { key: 'lateWord', label: 'Late' },
        ],
      })
    }
    if (post.withdrawn) return sections
    const inClass = (post.works ?? []).filter((w) => !w.leftClass)
    const waiting = inClass.filter((w) => !w.closed)
    if (post.accepts !== 'none' && waiting.length > 0) {
      sections.push({
        kind: 'form',
        title: 'More time',
        submit: 'Give more time',
        path: '/extensions',
        placement: 'action',
        fields: [
          hidden('postId', post.postId),
          { name: 'studentId', label: 'Student', kind: 'select', options: waiting.map((w) => ({ value: w.studentId, label: w.studentName })) },
          { name: 'dueAt', label: 'New due time for this student', kind: 'datetime', hint: `${post.timeZone}. After the due time of the class.` },
          { name: 'reason', label: 'Reason', hint: 'At least 5 characters. Only the staff of the class can see it.' },
        ],
      })
    }

    const students = data.students as number
    if (post.kind === 'homework' && students > 0) {
      if (students > PAGE) {
        sections.push({
          kind: 'links',
          title: 'Students',
          links: Array.from({ length: Math.ceil(students / PAGE) }, (_, i) => ({
            label: `${i * PAGE + 1} to ${Math.min((i + 1) * PAGE, students)}`,
            href: `/m/learning/item?postId=${post.postId}&from=${i * PAGE}`,
            active: data.from === i * PAGE,
          })),
        })
      }
      sections.push({
        kind: 'form',
        title: 'Who did it',
        submit: 'Save ticks',
        path: '/ticks',
        placement: 'inline',
        fields: [
          hidden('postId', post.postId),
          {
            name: 'rows',
            label: 'Students',
            kind: 'lines',
            fixed: true,
            value: 'tickRows',
            columns: [
              { name: 'studentId', label: 'Student id', kind: 'hidden' },
              { name: 'wasState', label: 'Loaded state', kind: 'hidden' },
              // The choice comes before the name: on a phone the second column is what can be seen.
              {
                name: 'state',
                label: 'State',
                kind: 'select',
                optional: true,
                // The host draws the empty first choice itself.
                options: Object.entries(WORDS).map(([value, label]) => ({ value, label })),
              },
              { name: 'studentName', label: 'Student', readonly: true },
            ],
          },
        ],
      })
    }
    sections.push({
      kind: 'form',
      title: 'Correct',
      keepTyped: true,
      submit: 'Save',
      path: '/posts/update',
      placement: 'action',
      fields: [
        hidden('postId', post.postId),
        hidden('revision', String(post.revision)),
        { name: 'title', label: 'Title', value: post.title },
        { name: 'body', label: post.kind === 'homework' ? 'What to do' : 'What was done', kind: 'textarea', rows: 4, optional: true, value: post.body },
        ...(post.dueAt ? [{ name: 'dueAt', label: 'Due', kind: 'datetime' as const, value: localInput(post.dueAt, post.timeZone), hint: `${post.timeZone}. Can only move later.` }] : []),
        { name: 'link', label: 'Link', optional: true, value: post.linkUrl ?? undefined, hint: 'Empty removes it.' },
        ...(post.kind === 'homework' ? handInFields(post.accepts, post.cutoffAt ? localInput(new Date(post.cutoffAt), post.timeZone) : '') : []),
      ],
    })
    sections.push({
      kind: 'form',
      title: 'Withdraw',
      submit: 'Withdraw',
      path: '/posts/withdraw',
      placement: 'action',
      fields: [hidden('postId', post.postId), { name: 'reason', label: 'Reason', hint: 'At least 5 characters' }],
    })
    return sections
  },
}

/** What was handed in before the newest attempt, with what the teacher said to it. */
const earlierSections = (earlier: Work[] = []): PluginSection[] => earlier.flatMap((w): PluginSection[] => [
  { kind: 'prose', title: `Attempt ${w.attempt}. Handed in ${w.handedText}${w.late ? ', late' : ''}.`, text: w.body },
  ...(w.feedback ? [{ kind: 'prose' as const, title: `Feedback on attempt ${w.attempt}`, text: w.feedback }] : []),
])

/** The student's own hand-in: what the teacher said, what was sent, and the box to write in. The guardian only reads. */
function ownWork(post: PostView): PluginSection[] {
  const sections: PluginSection[] = []
  const work = post.work
  if (work) sections.push({ kind: 'note', text: `${work.state}. Handed in ${work.handedText}.` })
  if (work?.feedback) sections.push({ kind: 'prose', title: 'Feedback', text: work.feedback })
  if (post.canHandIn) {
    // The due time here is the pupil's own, and counts to the end of its minute as the database counts it.
    const late = work && Math.floor(Date.now() / 60_000) * 60_000 > Date.parse(post.dueAt!)
    sections.push({
      kind: 'form',
      title: 'Hand in',
      keepTyped: true,
      ...(late ? { note: 'If you replace your work now, it counts as late.' } : {}),
      submit: 'Hand in',
      path: '/submissions',
      placement: 'inline',
      fields: [
        hidden('postId', post.postId),
        hidden('attempt', String(work ? work.attempt + (work.returned ? 1 : 0) : 1)),
        hidden('handedInAt', work?.handedInAt ?? ''),
        { name: 'body', label: 'Your work', kind: 'textarea', rows: 8, value: work?.body ?? '', hint: 'At most 10,000 characters.' },
      ],
    })
  } else if (work) {
    sections.push({ kind: 'prose', title: 'What was handed in', text: work.body })
  }
  // After the box: a form's id counts the sections before it.
  sections.push(...earlierSections(post.earlier))
  return sections
}

const work: PluginPage = {
  path: '/work',
  title: 'Handed-in work',
  roles: [...TEACHING],
  async load(actor, req) {
    return { work: await submissionView(actor, requiredParam(req, 'submissionId')) }
  },
  sections(data) {
    const w = data.work as SubmissionView
    const links = [{ label: 'All hand-ins', href: `/m/learning/item?postId=${w.postId}` }]
    if (w.nextId) links.push({ label: 'Next hand-in', href: `/m/learning/work?submissionId=${w.nextId}` })
    const sections: PluginSection[] = [
      { kind: 'links', links },
      {
        kind: 'figures',
        figures: [
          { label: 'Homework', value: w.title },
          { label: 'Student', value: w.leftClass ? `${w.studentName} (left the class)` : w.studentName },
          { label: 'State', value: w.state },
          { label: 'Handed in', value: w.handedText },
        ],
      },
      { kind: 'prose', title: 'Work', text: w.body },
    ]
    if (w.feedback) sections.push({ kind: 'prose', title: 'Feedback', text: w.feedback })
    // Only the staff of the class are told who has left it, and only they return work.
    if (w.leftClass === undefined || w.erased || w.returned || w.withdrawn) return [...sections, ...earlierSections(w.earlier)]
    sections.push({
      kind: 'form',
      title: 'Return',
      keepTyped: true,
      submit: 'Return',
      path: '/submissions/return',
      placement: 'inline',
      fields: [
        hidden('submissionId', w.submissionId),
        hidden('handedInAt', w.handedInAt),
        { name: 'feedback', label: 'Feedback', kind: 'textarea', rows: 4, optional: true, hint: 'At most 4,000 characters.' },
        { name: 'again', label: 'Let the student try again', kind: 'checkbox' },
      ],
    })
    return [...sections, ...earlierSections(w.earlier)]
  },
}

const mine: PluginPage = {
  path: '/me',
  title: 'My homework',
  menu: 'My homework',
  roles: ['student'],
  async load(actor: PluginActor) {
    const { items, more } = await studentPosts(actor, actor.id)
    return { more, items: items.map(listRow) }
  },
  sections(data) {
    const note: PluginSection[] = data.more ? [{ kind: 'note', text: 'Older entries are not shown. Homework that is still due comes first.' }] : []
    return [...note, {
      kind: 'table',
      rows: 'items',
      empty: 'Nothing set in the last two weeks.',
      fixedOrder: true,
      columns: [
        { key: 'title', label: 'Title', href: '/m/learning/item?postId={postId}' },
        { key: 'state', label: 'State' },
        { key: 'due', label: 'Due' },
        { key: 'subject', label: 'Subject' },
      ],
    }]
  },
}

export const pages: PluginPage[] = [home, item, mine, work, ...trainingPages]
