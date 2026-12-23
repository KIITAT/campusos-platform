import { param, requiredParam, TEACHING, type PluginActor, type PluginField, type PluginPage, type PluginSection } from '@campusos/module-framework'
import { withTenant } from '@campusos/db'
import { classList, classPosts, postView, studentPosts, tenantOf, zoneChoices, zoneFor, type Choice, type PostItem, type PostView, type StaffPost, type TickState } from './api'
import { localInput } from './api/time'

const PAGE = 200
const WORDS: Record<TickState, string> = { done: 'Done', not_done: 'Not done', excused: 'Excused' }
const word = (state: TickState | null) => (state ? WORDS[state] : 'Not checked yet')
const KIND_WORDS = { homework: 'Homework', diary: 'Diary' }

const today = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const hidden = (name: string, value: string): PluginField => ({ name, label: '', kind: 'hidden', value })

/** What a new post is written with, in the order a teacher fills it. */
function newFields(kind: 'homework' | 'diary', target: string, zone: string): PluginField[] {
  return [
    hidden('target', target),
    hidden('kind', kind),
    { name: 'title', label: 'Title' },
    { name: 'body', label: kind === 'homework' ? 'What to do' : 'What was done', kind: 'textarea', rows: 4, optional: true },
    ...(kind === 'homework' ? [{ name: 'dueAt', label: 'Due', kind: 'datetime' as const, hint: 'Ahead of now, within a year.' }] : []),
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
    const { zones, zone } = await withTenant(tenantOf(actor), async (tx) => ({ zones: await zoneChoices(tx), zone: (await zoneFor(tx, actor)) ?? '' }))
    return {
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
    if (choices.length === 0) return [{ kind: 'note', text: 'You have no class to post to.' }]
    const sections: PluginSection[] = [
      { kind: 'form', method: 'GET', path: '/', submit: 'Show', fields: [{ name: 'target', label: 'Class', kind: 'select', options: 'classes', value: target || undefined }] },
    ]
    if (data.more) sections.push({ kind: 'note', text: 'Showing 300 classes. Open one from a teacher\u2019s account or narrow by term.' })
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
      sections.push({ kind: 'form', title, submit: 'Post', path: '/posts', placement: 'action', fields: newFields(kind, target, data.zone as string) })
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
    }
  },
  sections(data) {
    const post = data.post as PostView
    const staff = post.roster !== undefined
    const sections: PluginSection[] = []
    if (post.withdrawn) sections.push({ kind: 'note', tone: 'warn', text: 'Withdrawn. Students and guardians no longer see this.' })
    sections.push({ kind: 'prose', title: post.title, text: post.body })
    sections.push({
      kind: 'figures',
      figures: [
        { label: 'Subject', value: post.subject },
        { label: 'Lesson day', value: post.forDate },
        ...(post.kind === 'homework' ? [{ label: 'Due', value: post.dueText }] : []),
        ...(post.kind === 'homework' && post.mine !== undefined ? [{ label: 'Checked', value: word(post.mine) }] : []),
      ],
    })
    if (post.kind === 'homework' && post.chooseChild) sections.push({ kind: 'note', text: 'Open this from your child\u2019s page to see the tick.' })
    if (post.linkHost) {
      sections.push({ kind: 'links', links: [{ label: `Open ${post.linkHost}`, href: `/api/v1/modules/learning/link?postId=${post.postId}` }] })
    }
    if (!staff || post.withdrawn) return sections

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
              { name: 'studentName', label: 'Student', readonly: true },
              {
                name: 'state',
                label: 'State',
                kind: 'select',
                optional: true,
                // The host draws the empty first choice itself.
                options: Object.entries(WORDS).map(([value, label]) => ({ value, label })),
              },
            ],
          },
        ],
      })
    }
    sections.push({
      kind: 'form',
      title: 'Correct',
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

const mine: PluginPage = {
  path: '/me',
  title: 'My homework',
  menu: 'My homework',
  roles: ['student'],
  async load(actor: PluginActor) {
    const items = await studentPosts(actor, actor.id)
    // Homework with the soonest due time first, then the diary, newest first.
    const due = (p: PostItem) => p.dueAt ?? ''
    const homework = items.filter((p) => p.kind === 'homework').sort((a, b) => due(a).localeCompare(due(b)))
    const rows = [...homework, ...items.filter((p) => p.kind === 'diary')]
    return { items: rows.map((p) => ({ ...p, state: p.kind === 'homework' ? word(p.state) : '', due: p.dueText || 'Diary' })) }
  },
  sections() {
    return [{
      kind: 'table',
      rows: 'items',
      empty: 'Nothing set in the last two weeks.',
      fixedOrder: true,
      columns: [
        { key: 'subject', label: 'Subject' },
        { key: 'title', label: 'Title', href: '/m/learning/item?postId={postId}' },
        { key: 'due', label: 'Due' },
        { key: 'state', label: 'State' },
      ],
    }]
  },
}

export const pages: PluginPage[] = [home, item, mine]
