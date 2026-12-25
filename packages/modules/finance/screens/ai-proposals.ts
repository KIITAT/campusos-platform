import type { PluginPage } from '@campusos/module-framework'
import { AI_NOT_SET_UP } from '@campusos/db/ai'
import { bankMatch, listBankMatches } from '../api/ai-bank-match'
import { ADMIN, as, OFFICE } from './kit'
import { chooseRecord, col, field, form, hidden, linkCol, moneyCols, object, page, rows, str, table } from './screen-kit'

const WHO = 'Whoever starts a run, or switched on the nightly run, cannot approve its proposals. Someone else has to.'
const LEFT_OUT = 'Bank accounts kept in a foreign currency are left out. Lines set aside are not looked at. Lines with the same amount as another line or entry within 30 days are left for you. A refused proposal is not made again as it was: match its good lines by hand.'
/** The page's own words. The reason stored with a proposal is written by the assistant's login, so it is not shown. */
const why = (lines: number) => `${lines} bank line(s), each proposed because it fitted one entry in the books and nothing else did: same amount, same direction, at most 30 days apart. All of this is checked again at approval; if it no longer holds, nothing is matched.`
const OFF = 'Bank match proposals are switched off. Proposals made earlier can still be read and refused, but not approved.'

export const aiProposalPages: PluginPage[] = [
  page({ path: '/ai-proposals', title: 'Bank match proposals', menu: 'Money', roles: OFFICE,
    async load(actor) { return { ...await listBankMatches(as(actor)) } },
    sections: data => {
      const state = object(data.state)
      return [
        ...(!state.ready ? [{ kind: 'note' as const, text: AI_NOT_SET_UP }] : !state.enabled ? [{ kind: 'note' as const, text: OFF }] : []),
        { kind: 'note', text: WHO },
        { kind: 'note', text: LEFT_OUT },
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
        ...(p.status !== 'invalid' ? [{ kind: 'prose' as const, title: 'Why', text: why(rows(data.lines).length) }] : []),
        { kind: 'figures', figures: [
          { label: 'State', value: str(p.status).replaceAll('_', ' ') },
          { label: 'Bank account', value: str(p.bankAccount) },
          { label: 'Started by', value: `${str(p.startedBy) || 'someone who has left'} (${p.trigger === 'schedule' ? 'nightly run' : 'by hand'})` },
          { label: 'Made by', value: `${str(p.codeVersion)}${p.model ? ` with ${str(p.model)}` : ', no model'}` },
        ] },
        table('Lines to match', 'lines', [col('day', 'date'), col('description'), col('reference'), col('direction'), ...moneyCols('amountPaise'), col('postingDay', 'date'), col('entry', undefined, { href: '{entryHref}' }), col('memo')], { pageSize: 50, fixedOrder: true }),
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
