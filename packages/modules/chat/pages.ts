import type { PluginPage } from '@campusos/module-framework'
import { ADMIN, STAFF, getSettings, listConversations, reviewList, reviewMessages, type ReviewMessage, type ReviewRow } from './api'

const API = '/api/v1/modules/chat'

const KIND: Record<string, string> = { channel: 'Channel', private_channel: 'Private', dm: 'Direct', group: 'Group', guardian: 'Parent', meeting: 'Meeting' }

export const pages: PluginPage[] = [
  {
    path: '/', title: 'Chat', menu: 'Chat', roles: [...STAFF, 'parent'],
    load: async (actor) => {
      const rows = await listConversations(actor).catch(() => [])
      return { conversations: rows.slice(0, 10).map(c => ({ id: c.id, title: c.name ?? c.members.map(m => m.name).join(', '), kind: KIND[c.kind] ?? c.kind, unread: c.unread })) }
    },
    sections: () => [
      { kind: 'shortcuts', items: [{ label: 'Open chat', href: '/chat', description: 'Messages, channels and search' }] },
      { kind: 'table', title: 'Recent conversations', rows: 'conversations', empty: 'No conversations yet.', columns: [
        { key: 'title', label: 'Conversation', href: '/chat?c={id}' }, { key: 'kind', label: 'Kind' }, { key: 'unread', label: 'Unread' },
      ] },
    ],
  },
  {
    path: '/settings', title: 'Chat retention', menu: 'Retention', roles: [...ADMIN],
    load: async (actor) => ({ settings: await getSettings(actor).catch(() => null) }),
    sections: (data) => {
      const s = data.settings as { retentionDays: number } | null
      return [
        { kind: 'note', text: 'Messages older than this are deleted, with their files. A conversation with a parent or student, or a meeting that included them, is kept for at least 365 days whatever this says.' },
        { kind: 'figures', figures: [{ label: 'Keep messages for', value: s ? `${s.retentionDays} days` : 'Unavailable' }] },
        { kind: 'form', title: 'Change retention', submit: 'Save', path: '/settings', placement: 'inline', roles: [...ADMIN],
          fields: [{ name: 'retentionDays', label: 'Days (30 to 3650)', kind: 'number', value: String(s?.retentionDays ?? 365) }] },
      ]
    },
  },
  {
    path: '/review', title: 'Safeguarding review', menu: 'Review', roles: [...ADMIN],
    load: async (actor, request) => {
      const params = new URL(request.url).searchParams
      const open = params.get('c')
      const list = await reviewList(actor, { page: params.get('page') ?? undefined }).catch(() => ({ rows: [] as ReviewRow[], total: 0, page: 1, pageSize: 50 }))
      const opened = open ? await reviewMessages(actor, { conversation: open }).catch(() => null) : null
      return {
        conversations: list.rows, total: list.total, open, asked: open !== null,
        opened: opened ? { id: opened.conversation.id, student: opened.conversation.studentName ?? 'a meeting', people: opened.conversation.members.map((m) => m.name).join(', ') } : null,
        fileRows: (opened?.messages ?? []).flatMap((m) => m.attachments.map((a) => ({ id: a.id, name: a.name, createdAt: m.createdAt, authorName: m.authorName }))),
        messages: (opened?.messages ?? []).map((m: ReviewMessage) => ({ ...m, state: m.deleted ? `deleted by ${m.deletedByName ?? 'someone'}` : m.edited ? 'edited' : '', files: m.attachments.map((a) => a.name).join(', ') })),
      }
    },
    sections: (data) => {
      const opened = data.opened as { id: string; student: string; people: string } | null
      return [
        { kind: 'note', tone: 'warn', text: 'Opening a conversation here is recorded against your name, with the reason "Safeguarding review". Staff-only conversations are not shown.' },
        ...(opened ? [
          { kind: 'shortcuts' as const, title: `About ${opened.student}: ${opened.people}`, items: [{ label: 'Export as CSV', href: `${API}/export.csv?conversation=${opened.id}`, description: 'Every message, with deleted ones marked' }] },
          { kind: 'table' as const, title: 'Messages', rows: 'messages', fixedOrder: true, noExport: true, empty: 'No messages.', columns: [
            { key: 'createdAt', label: 'Sent', kind: 'when' as const }, { key: 'authorName', label: 'From' }, { key: 'authorRole', label: 'Role' },
            { key: 'body', label: 'Message' }, { key: 'state', label: 'State' }, { key: 'files', label: 'Files' },
          ] },
          { kind: 'table' as const, title: 'Files', rows: 'fileRows', fixedOrder: true, noExport: true, empty: 'No files in this conversation.', columns: [
            { key: 'createdAt', label: 'Sent', kind: 'when' as const }, { key: 'authorName', label: 'From' },
            { key: 'name', label: 'File (download)', href: `${API}/attachment?id={id}` },
          ] },
        ] : data.asked ? [{ kind: 'note' as const, tone: 'warn' as const, text: 'That conversation is not available for review.' }] : []),
        { kind: 'table', title: 'Conversations with parents, students or guests', rows: 'conversations', empty: 'None yet.', columns: [
          { key: 'members', label: 'People', href: '/m/chat/review?c={id}' }, { key: 'studentName', label: 'About' }, { key: 'kind', label: 'Kind' },
          { key: 'messages', label: 'Messages' }, { key: 'lastMessageAt', label: 'Last message', kind: 'when' },
        ] },
      ]
    },
  },
]
