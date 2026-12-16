import type { PluginPage } from '@campusos/module-framework'

export const pages: PluginPage[] = [
  {
    path: '/',
    title: 'Government returns',
    menu: 'Returns',
    roles: ['institution_admin', 'super_admin'],
    async load() {
      return {}
    },
    sections: () => [
      {
        kind: 'note',
        text: 'Statutory facts and the files and tables the regulators ask for, built from the records kept here. Nothing is sent to any government system from this screen.',
      },
    ],
  },
  {
    path: '/me',
    title: 'My statutory details',
    menu: 'My statutory details',
    roles: ['student'],
    async load() {
      return {}
    },
    sections: () => [{ kind: 'note', text: 'Ask the office to correct anything here.' }],
  },
]
