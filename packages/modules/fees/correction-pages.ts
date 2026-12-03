import { formatPaise } from '@campusos/money'
import { param, type PluginPage, type PluginSection } from '@campusos/module-framework'
import { chargeForCredit, receiptRepairView, type Actor } from './api'

/**
 * The office's two corrections (P1-03f): a credit note against an invoiced
 * student charge, and the two-administrator repair of a receipt reversed
 * free-hand in Finance. Administrators only; the refund of money already paid
 * stays on the student page.
 */

const ADMIN = ['institution_admin', 'super_admin'] as const

/** "Charge credit notes" on a student's ledger (decision 1141): the amount and the charge, never the reason or the approver. */
export function creditNotesSection(data: Record<string, unknown>): PluginSection[] {
  const rows = data.creditNotes
  if (!Array.isArray(rows) || rows.length === 0) return []
  return [
    {
      kind: 'table',
      title: 'Charge credit notes',
      rows: 'creditNotes',
      empty: 'None.',
      columns: [
        { key: 'id', label: 'Credit note', kind: 'code' },
        { key: 'chargeLabel', label: 'Charge' },
        { key: 'amountPaise', label: 'Amount', kind: 'money' },
        { key: 'issuedAt', label: 'Issued', kind: 'date' },
      ],
    },
  ]
}

export const correctionPages: PluginPage[] = [
  {
    path: '/charge-credit',
    title: 'Credit a student charge',
    roles: [...ADMIN],
    async load(actor, req) {
      const chargeId = param(req, 'chargeId') ?? ''
      return { chargeId, charge: chargeId ? await chargeForCredit(actor as Actor, chargeId) : null }
    },
    sections: (data) => {
      const c = data.charge as Awaited<ReturnType<typeof chargeForCredit>>
      if (!c) {
        return [
          {
            kind: 'note',
            tone: 'warn',
            text: 'Open a charge from Student charges to credit it. The charge was not found in this institution.',
          },
          { kind: 'links', links: [{ label: 'Student charges', href: '/m/fees/student-charges' }] },
        ]
      }
      const left = c.amountPaise - c.creditedPaise
      return [
        {
          kind: 'note',
          text:
            'A credit note corrects what a charge billed: the charge stays on the invoice and the amount owed falls. ' +
            'It does not refund anything. Money already paid is given back by a refund against its receipt, on the student page.',
        },
        {
          kind: 'figures',
          figures: [
            { label: 'Charge', value: c.label },
            { label: 'Billed', value: formatPaise(c.amountPaise) },
            { label: 'Credited so far', value: formatPaise(c.creditedPaise) },
            { label: 'Left to credit', value: formatPaise(Math.max(0, left)) },
          ],
        },
        ...(c.creditable
          ? ([
              {
                kind: 'form',
                title: 'Issue a credit note',
                submit: 'Issue credit note',
                path: '/charges/credit',
                fields: [
                  { name: 'chargeId', kind: 'hidden', label: '', value: c.id },
                  { name: 'amount', label: 'Amount', kind: 'money', hint: 'Rupees, at most what is left to credit.' },
                  { name: 'reason', label: 'Reason', kind: 'textarea', rows: 2, hint: 'At least five characters; kept internal.' },
                ],
              },
            ] as PluginSection[])
          : ([{ kind: 'note', tone: 'warn', text: 'This charge is not on a live invoice, so it cannot be credited. Cancel it from Student charges instead.' }] as PluginSection[])),
        {
          kind: 'links',
          title: 'To give money back',
          links: [{ label: 'Open the student ledger to refund a receipt', href: `/m/fees/student?studentId=${encodeURIComponent(c.studentId)}&termId=${c.termId}` }],
        },
      ]
    },
  },

  {
    path: '/receipt-repairs',
    title: 'Repair a reversed receipt',
    menu: 'Receipt repairs',
    roles: [...ADMIN],
    async load(actor, req) {
      const receiptNo = (param(req, 'receiptNo') ?? '').trim()
      const v = await receiptRepairView(actor as Actor, receiptNo || undefined)
      return {
        receiptNo,
        candidate: v.candidate,
        pending: v.pending.map((p) => ({ ...p, requestedAt: p.requestedAt.toISOString() })),
        pendingOptions: v.pending.map((p) => ({ value: p.id, label: `${p.receiptNo}, requested ${p.requestedAt.toISOString().slice(0, 10)}` })),
      }
    },
    sections: (data) => {
      const cand = data.candidate as { paymentId: string; receiptNo: string } | null
      const pending = (data.pending as unknown[]) ?? []
      return [
        {
          kind: 'note',
          text:
            'For a receipt whose entry in the books was reversed free-hand in Finance, so the ledger still reads it as paid. ' +
            'One administrator requests the repair; a different one, who did not record the receipt, applies or rejects it. ' +
            'Applying marks the receipt void and tells the student and guardians. The reversal is already in the books: no entry is added.',
        },
        {
          kind: 'form',
          title: 'Find a receipt',
          submit: 'Find',
          path: '/receipt-repairs',
          method: 'GET',
          fields: [{ name: 'receiptNo', label: 'Receipt number', hint: 'Exactly as printed.', value: String(data.receiptNo ?? '') }],
        },
        ...(data.receiptNo && !cand && pending.length === 0
          ? ([{ kind: 'note', tone: 'warn', text: 'That receipt has no eligible legacy reversal, or no such receipt exists.' }] as PluginSection[])
          : []),
        ...(cand
          ? ([
              {
                kind: 'form',
                title: `Request a repair of ${cand.receiptNo}`,
                submit: 'Request repair',
                path: '/receipt-repairs/request',
                fields: [
                  { name: 'paymentId', kind: 'hidden', label: '', value: cand.paymentId },
                  { name: 'reason', label: 'Why', kind: 'textarea', rows: 2, hint: 'At least five characters.' },
                ],
              },
            ] as PluginSection[])
          : []),
        {
          kind: 'table',
          title: 'Waiting for a decision',
          rows: 'pending',
          empty: 'None.',
          columns: [
            { key: 'receiptNo', label: 'Receipt', kind: 'code' },
            { key: 'requestedAt', label: 'Requested', kind: 'date' },
          ],
        },
        ...(pending.length > 0
          ? ([
              {
                kind: 'form',
                title: 'Decide a request',
                note: 'You cannot decide a request you made, or one on a receipt you recorded.',
                submit: 'Decide',
                path: '/receipt-repairs/decide',
                fields: [
                  { name: 'repairId', label: 'Request', kind: 'select', options: 'pendingOptions' },
                  {
                    name: 'decision',
                    label: 'Decision',
                    kind: 'radio',
                    options: [
                      { value: 'applied', label: 'Apply: void the receipt' },
                      { value: 'rejected', label: 'Reject' },
                    ],
                  },
                  { name: 'reason', label: 'Reason', kind: 'textarea', rows: 2, hint: 'At least five characters.' },
                ],
              },
            ] as PluginSection[])
          : []),
      ]
    },
  },
]
