import { ADMIN, param, requiredParam, TEACHING, type PluginActor, type PluginField, type PluginPage, type PluginSection } from '@campusos/module-framework'
import { withTenant } from '@campusos/db'
import { classList, classPosts, filesOn, isAdmin, itemView, materialClasses, materialOf, unitView, type ItemView, settingsView, TEACHER_TYPES, type SettingsView, postView, studentPosts, tenantOf, zoneChoices, zoneFor, listRow, tickWord, WORDS, submissionView, type Choice, type PostView, type StaffPost, type SubmissionView, type Work } from './api'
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
      // Asked only for the staff of the class, who alone get a form for it.
      // The operator may not add a file (D2932).
      filesOn: post.roster !== undefined && actor.role !== 'super_admin' && (await withTenant(tenantOf(actor), (tx) => filesOn(tx, tenantOf(actor)))),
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
    if (post.file) sections.push({ kind: 'links', links: [{ label: `Download ${post.file.name}`, href: `/api/v1/modules/learning/file?fileId=${post.file.fileId}` }] })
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
    // Staff can always take a file away, also when files are off or the post is withdrawn (NEW-2535).
    if (post.file) sections.push(removeFileForm(post.file.fileId))
    if (post.withdrawn) return sections
    if (!post.file && data.filesOn) sections.push(addFileForm(post))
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

/** Take the file away, or add the one file (D2924). */
const removeFileForm = (fileId: string): PluginSection =>
  ({ kind: 'form', title: 'Remove the file', submit: 'Remove', path: '/files/remove', placement: 'action', note: 'Students can no longer open it.', fields: [hidden('fileId', fileId)] })

function addFileForm(post: PostView): PluginSection {
  return {
    kind: 'form',
    title: 'Add a file',
    submit: 'Add',
    path: '/files',
    placement: 'action',
    fields: [
      hidden('postId', post.postId),
      { name: 'file', label: 'File', kind: 'file', accept: TEACHER_TYPES.join(','), hint: 'PDF, photo, Word, Excel or PowerPoint, at most 10 MB. The place is taken out of photos, not out of other files.' },
    ],
  }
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

const megabytes = (n: number) => `${String(n).replace(/\B(?=(\d{3})+$)/g, ',')} MB`
/** Rounded up, so that a small file never reads as none. */
const inMegabytes = (bytes: number) => Math.ceil(bytes / (1024 * 1024))

const files: PluginPage = {
  path: '/files',
  title: 'Files',
  menu: 'Files',
  roles: [...ADMIN],
  async load(actor) {
    const view = await settingsView(actor)
    const largest = view.largest.map((f) => ({ ...f, name: f.removed ? `${f.name} (removed, free after tonight)` : f.name, mb: inMegabytes(f.size) }))
    return { view, operator: actor.role === 'super_admin', largest }
  },
  sections(data) {
    const view = data.view as SettingsView
    const notes = [
      !view.documentsOn && 'Files need the Documents module. Switch it on first.',
      view.quotaMb === 0 && 'This institution has no file space yet. The operator of the server gives it.',
      view.quotaMb > 0 && view.usedBytes > view.quotaMb * 1024 * 1024 * 0.8 && 'More than four fifths of the space is used. When it is full, no file can be added.',
    ].filter((n): n is string => Boolean(n))
    const sections: PluginSection[] = [
      {
        kind: 'figures',
        figures: [
          { label: 'Space', value: view.quotaMb ? megabytes(view.quotaMb) : 'none' },
          { label: 'Used', value: megabytes(inMegabytes(view.usedBytes)) },
          { label: 'Files', value: String(view.count) },
        ],
      },
      ...notes.map((text): PluginSection => ({ kind: 'note', tone: 'warn', text })),
      {
        kind: 'form',
        title: 'Teachers may add files',
        submit: 'Save',
        path: '/settings',
        placement: 'inline',
        note: 'Switching this off stops new files. Files already added stay open to the class until a teacher removes them. Every file is also in every backup. Files are deleted after 400 days.',
        fields: [{ name: 'teacherFiles', label: 'Teachers may add files', kind: 'select', options: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }], value: view.teacherFiles ? 'on' : 'off' }],
      },
    ]
    if (data.operator) {
      sections.push({
        kind: 'form',
        title: 'Space',
        submit: 'Save',
        path: '/settings/space',
        placement: 'inline',
        roles: ['super_admin'],
        fields: [
          { name: 'quotaMb', label: 'Space in MB', kind: 'number', value: String(view.quotaMb || 2048), hint: '0 for none, or 100 to 51,200. With seven daily backups on the same disk, plan nine times this.' },
          { name: 'backups', label: 'Are old backups deleted on this server, and is the nightly clean-up running?', kind: 'select', options: [{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }], value: 'no' },
        ],
      })
    }
    sections.push({
      kind: 'table',
      title: 'Largest files',
      rows: 'largest',
      empty: 'No files yet.',
      columns: [
        { key: 'name', label: 'Name', href: '/m/learning/item?postId={postId}' },
        { key: 'className', label: 'Class' },
        { key: 'mb', label: 'MB' },
        { key: 'addedOn', label: 'Added on', kind: 'date' },
      ],
    })
    return sections
  },
}

const KIND_OF = { page: 'Page', link: 'Link', file: 'File' }
const PLACE = { label: 'Place in the order', kind: 'number' as const, hint: '1 comes first.' }
const childQuery = (studentId: string) => (studentId ? `&studentId=${studentId}` : '')

const materialPage: PluginPage = {
  path: '/material',
  title: 'Material',
  menu: 'Material',
  roles: [...TEACHING, 'student', 'parent'],
  async load(actor, req) {
    const studentId = actor.role === 'parent' ? (param(req, 'studentId') ?? '') : ''
    // The staff's list is cut at 300 classes, and says so (NEW-2540).
    const staff = actor.role !== 'student' && actor.role !== 'parent'
    const { choices: classes, more } = staff ? await classList(actor) : { choices: await materialClasses(actor, studentId || undefined), more: false }
    const target = param(req, 'target') || (classes.length === 1 ? classes[0]!.value : '')
    const view = target ? await materialOf(actor, target, studentId || undefined) : null
    const units = view?.units ?? []
    const rows = units.flatMap((u) => u.items.length === 0
      ? [{ unit: u.title, itemHref: '', title: '', kind: '', read: '', state: '' }]
      : u.items.map((i) => ({ unit: u.title, itemHref: `/m/learning/material/item?itemId=${i.itemId}${childQuery(studentId)}`, title: i.title, kind: KIND_OF[i.kind], read: i.students === undefined ? '' : `${i.readBy} of ${i.students}`, state: i.state ?? '' })))
    return {
      classes,
      more,
      target,
      studentId,
      staff,
      parent: actor.role === 'parent',
      as: view?.as ?? null,
      units: units.map((u) => ({ unitId: u.unitId, title: u.title })),
      rows,
    }
  },
  sections(data) {
    const classes = data.classes as Choice[]
    const target = data.target as string
    const studentId = data.studentId as string
    const staff = data.as === 'staff'
    if (data.parent && !studentId) return [{ kind: 'note', text: 'Open this from your child\u2019s page.' }]
    if (classes.length === 0) {
      const none = data.parent ? 'Your child\u2019s classes have no material yet.' : 'None of your classes has material yet.'
      return [{ kind: 'note', text: data.staff ? 'You have no class to post to.' : none }]
    }
    const sections: PluginSection[] = [
      { kind: 'form', method: 'GET', path: '/material', submit: 'Show', fields: [
        ...(studentId ? [hidden('studentId', studentId)] : []),
        { name: 'target', label: 'Class', kind: 'select', options: 'classes', value: target || undefined },
      ] },
    ]
    if (data.more) sections.push({ kind: 'note', text: 'Showing 300 classes. Open any other from its teacher\u2019s account.' })
    if (!target) return sections
    sections.push({
      kind: 'table',
      title: 'Units',
      rows: 'rows',
      empty: staff ? 'Nothing here yet. Start with a unit.' : 'Your teacher has not put anything here yet.',
      fixedOrder: true,
      columns: [
        { key: 'unit', label: 'Unit' },
        { key: 'title', label: 'Title', href: '{itemHref}' },
        { key: 'kind', label: 'Kind' },
        staff ? { key: 'read', label: 'Read' } : { key: 'state', label: 'State' },
      ],
    })
    if (!staff) return sections
    const units = data.units as { unitId: string; title: string }[]
    if (units.length > 0) sections.push({ kind: 'links', title: 'Change a unit', links: units.map((u) => ({ label: u.title, href: `/m/learning/material/unit?unitId=${u.unitId}` })) })
    sections.push({ kind: 'form', title: 'New unit', submit: 'Add unit', path: '/units', placement: 'action', fields: [
      hidden('target', target),
      { name: 'title', label: 'Title', hint: 'A topic or a week, such as Week 3: Fractions' },
    ] })
    if (units.length === 0) return sections
    const unit: PluginField = { name: 'unitId', label: 'Unit', kind: 'select', options: units.map((u) => ({ value: u.unitId, label: u.title })) }
    sections.push({ kind: 'form', title: 'New page', submit: 'Add page', path: '/items', placement: 'action', keepTyped: true, fields: [
      hidden('kind', 'page'), unit,
      { name: 'title', label: 'Title' },
      { name: 'body', label: 'Text', kind: 'textarea', rows: 10, hint: 'Plain text, at most 20,000 characters.' },
    ] })
    sections.push({ kind: 'form', title: 'New link', submit: 'Add link', path: '/items', placement: 'action', fields: [
      hidden('kind', 'link'), unit,
      { name: 'title', label: 'Title' },
      { name: 'link', label: 'Link', hint: 'Starts with https://' },
      { name: 'body', label: 'Note', kind: 'textarea', rows: 3, optional: true },
    ] })
    return sections
  },
}

const materialUnit: PluginPage = {
  path: '/material/unit',
  title: 'Unit',
  roles: [...TEACHING],
  async load(actor, req) {
    return { unit: await unitView(actor, requiredParam(req, 'unitId')) }
  },
  sections(data) {
    const u = data.unit as { unitId: string; title: string; position: number }
    return [
      { kind: 'form', title: 'Change', submit: 'Save', path: '/units/update', placement: 'inline', fields: [
        hidden('unitId', u.unitId),
        { name: 'title', label: 'Title', value: u.title },
        { name: 'position', value: String(u.position), ...PLACE },
      ] },
      { kind: 'form', title: 'Remove', submit: 'Remove', path: '/units/remove', placement: 'action', note: 'Everything in this unit disappears for students. This cannot be undone.', fields: [hidden('unitId', u.unitId)] },
    ]
  },
}

const materialItem: PluginPage = {
  path: '/material/item',
  title: 'Material',
  roles: [...TEACHING, 'student', 'parent'],
  async load(actor, req) {
    const studentId = actor.role === 'parent' ? (param(req, 'studentId') ?? '') : ''
    const item = await itemView(actor, requiredParam(req, 'itemId'), studentId || undefined)
    return { studentId, item, readers: (item.readers ?? []).map((r) => ({ name: r.name, state: r.state || 'Not yet' })) }
  },
  sections(data) {
    const i = data.item as ItemView
    const sections: PluginSection[] = [{ kind: 'prose', title: i.title, text: i.body }]
    if (i.linkHost) sections.push({ kind: 'links', links: [{ label: `Open ${i.linkHost}`, href: `/api/v1/modules/learning/material/link?itemId=${i.itemId}${childQuery(data.studentId as string)}` }] })
    if (i.as !== 'staff') {
      if (i.state) sections.push({ kind: 'note', text: i.state })
      if (i.as === 'student' && i.state !== 'Read') {
        sections.push({ kind: 'form', submit: 'I have read this', path: '/reads', placement: 'inline', fields: [hidden('itemId', i.itemId), hidden('revision', String(i.revision))] })
      }
      return sections
    }
    sections.push({
      kind: 'table',
      title: 'Who has read it',
      rows: 'readers',
      empty: 'No pupil is in this class.',
      columns: [{ key: 'name', label: 'Student' }, { key: 'state', label: 'State' }],
    })
    sections.push({ kind: 'form', title: 'Change', submit: 'Save', path: '/items/update', placement: 'action', keepTyped: true, fields: [
      hidden('itemId', i.itemId),
      hidden('revision', String(i.revision)),
      { name: 'title', label: 'Title', value: i.title },
      ...(i.kind === 'link'
        ? [
            { name: 'link', label: 'Link', value: i.linkUrl ?? '', hint: 'Starts with https://' },
            { name: 'body', label: 'Note', kind: 'textarea' as const, rows: 3, optional: true, value: i.body },
          ]
        : [{ name: 'body', label: 'Text', kind: 'textarea' as const, rows: 10, value: i.body, hint: 'Plain text, at most 20,000 characters.' }]),
      { name: 'position', value: String(i.position), ...PLACE },
    ] })
    sections.push({ kind: 'form', title: 'Remove', submit: 'Remove', path: '/items/remove', placement: 'action', note: 'It disappears for students. This cannot be undone.', fields: [hidden('itemId', i.itemId)] })
    return sections
  },
}

export const pages: PluginPage[] = [home, item, mine, work, materialPage, materialUnit, materialItem, files, ...trainingPages]
