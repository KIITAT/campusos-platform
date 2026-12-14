import type { PluginPage } from '@campusos/module-framework'
import { STAFF, listConversations } from './api'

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
]
