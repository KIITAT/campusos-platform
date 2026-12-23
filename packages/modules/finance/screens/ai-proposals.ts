import type { PluginPage } from '@campusos/module-framework'
import { AI_NOT_SET_UP } from '@campusos/db/ai'
import { bankMatch, listBankMatches } from '../api/ai-bank-match'
import { ADMIN, as, OFFICE } from './kit'
import { chooseRecord, col, field, form, hidden, linkCol, moneyCols, object, page, str, table } from './screen-kit'

const WHO = 'Whoever starts a run, or switched on the nightly run, cannot approve its proposals. Someone else has to.'
const OFF = 'Bank match proposals are switched off. Proposals made earlier can still be read and refused, but not approved.'

export const aiProposalPages: PluginPage[] = [
  page({ path: '/ai-proposals', title: 'Bank match proposals', menu: 'Money', roles: OFFICE,
    async load(actor) { return { ...await listBankMatches(as(actor)) } },
    sections: data => {
      const state = object(data.state)
      return [
        ...(!state.ready ? [{ kind: 'note' as const, text: AI_NOT_SET_UP }] : !state.enabled ? [{ kind: 'note' as const, text: OFF }] : []),
        { kind: 'note', text: WHO },
        table('Proposals', 'proposals', [linkCol('title', '/ai-proposal'), ...moneyCols('amountPaise'), col('status', 'status'), col('createdAt', 'when')]),
        table('Runs', 'runs', [col('startedAt', 'when'), col('trigger'), col('startedBy'), col('status', 'status'), col('proposals'), col('outcome', 'status')]),
        ...(state.ready && state.enabled ? [form('Look for matches now', '/ai-proposals/run', [])] : []),
        ...(state.enabled ? [form('Switch off', '/ai-proposals/switch', [hidden('enabled', 'off')], {}, ADMIN)]
          : state.ready ? [form('Switch on', '/ai-proposals/switch', [hidden('enabled', 'on')], {}, ADMIN)] : []),
      ]
    },
  }),
  page({ path: '/ai-proposal', title: 'Bank match proposal', roles: OFFICE,
    async load(actor, request) {
      const id = new URL(request.url).searchParams.get('id')
      if (!id) return { document: {} }
      const document = await bankMatch(as(actor), id)
      return { document, lines: document.lines, decisions: document.decisions }
    },
    sections: data => {
      const p = object(data.document)
      if (!p.id) return [chooseRecord]
      return [
        ...(!p.enabled && p.status === 'waiting' ? [{ kind: 'note' as const, text: OFF }] : []),
        { kind: 'prose', title: 'Why', text: str(p.reason) },
        { kind: 'figures', figures: [
          { label: 'State', value: str(p.status).replaceAll('_', ' ') },
          { label: 'Started by', value: `${str(p.startedBy) || 'someone who has left'} (${p.trigger === 'schedule' ? 'nightly run' : 'by hand'})` },
          { label: 'Made by', value: `${str(p.codeVersion)}${p.model ? ` with ${str(p.model)}` : ', no model'}` },
        ] },
        table('Lines to match', 'lines', [col('day', 'date'), col('description'), col('reference'), col('direction'), ...moneyCols('amountPaise'), col('postingDay', 'date'), col('memo')]),
        table('Decisions', 'decisions', [col('decision', 'status'), col('by'), col('note'), col('createdAt', 'when')]),
        { kind: 'note', text: WHO },
        ...(p.mayDecide ? [
          ...(p.enabled ? [form('Approve and match', '/ai-proposals/decide', [hidden('proposalId', p.id), hidden('step', p.step), hidden('decision', 'approved'), field('note')])] : []),
          form('Refuse', '/ai-proposals/decide', [hidden('proposalId', p.id), hidden('step', p.step), hidden('decision', 'rejected'), field('note', 'textarea', { optional: false, label: 'Why it is refused' })]),
        ] : []),
      ]
    },
  }),
]
