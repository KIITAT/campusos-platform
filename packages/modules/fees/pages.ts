import { formatPaise } from '@campusos/money'
import { param, type PluginPage } from '@campusos/module-framework'
import { listStructure } from '@campusos/module-academic/api'
import { CATEGORY_LABELS, STUDENT_CATEGORIES } from '@campusos/module-academic/schema'
import {
  duesPage,
  duesReport,
  invoicePage,
  listAwards,
  listDropCredits,
  listFeeItems,
  listLateFees,
  listInvoices,
  listRefundRules,
  listScholarships,
  listStudentCharges,
  cancellableCharges,
  chargePage,
  reconciliation,
  studentLedger,
  studentLedgerWithStatement,
  gatewayReceiptIds,
  type Actor,
  qrSection,
  upiFor,
  type UpiPay,
} from './api'
import { chartDataKey } from '@campusos/module-framework/chart-datasets'
import { readLandingChart } from './landing-chart'
import { transferPages } from './transfer-pages'
import { correctionPages, creditNotesSection } from './correction-pages'

/**
 * The finance desk, declared rather than drawn.
 *
 * These were four bespoke pages in the host application. They are here now,
 * because a module that can be installed after the host was built cannot leave
 * its screens behind in it. What the host renders from this is the same three
 * things every module needs -- a table, a form, a figure -- so the whole product
 * still looks like one product.
 */

const OFFICE = ['institution_admin', 'super_admin', 'accounts_staff'] as const
const ADMIN = ['institution_admin', 'super_admin'] as const
/** The most rows a table shows (the framework's cap): a running balance must not be cut mid-way. */
const STATEMENT_ROWS = 500

/** The term being looked at: asked for, else the current one, else the last. */
async function termFor(actor: Actor, req: Request) {
  const structure = await listStructure(actor)
  const wanted = param(req, 'termId')
  return {
    structure,
    term:
      structure.terms.find((t) => t.id === wanted) ??
      structure.terms.find((t) => t.isCurrent) ??
      structure.terms.at(-1) ??
      null,
  }
}

export const pages: PluginPage[] = [
  {
    path: '/',
    title: 'Fees',
    menu: 'Charges',
    roles: [...OFFICE],
    async load(actor) {
      const a = actor as Actor
      const [items, structure, lateFees] = await Promise.all([listFeeItems(a), listStructure(a), listLateFees(a)])
      return {
        items: items.map((i) => ({
          ...i,
          dueOn: i.dueOn ? i.dueOn.toISOString() : null,
          category: i.category ? CATEGORY_LABELS[i.category as keyof typeof CATEGORY_LABELS] : null,
        })),
        categoryOptions: STUDENT_CATEGORIES.map((v) => ({ value: v, label: CATEGORY_LABELS[v] })),
        lateFees,
        lateFeeOptions: lateFees.map((r) => ({
          value: r.id,
          label: `${r.termCode}: ${formatPaise(r.amountPaise)} after ${r.afterDays} days`,
        })),
        programs: structure.programs.map((p) => ({
          value: p.id,
          label: `${p.code} - ${p.name}`,
        })),
        terms: structure.terms.map((t) => ({
          value: t.id,
          label: `${t.code} - ${t.name}${t.isCurrent ? ' (current)' : ''}`,
        })),
      }
    },
    landingChartIds: ['posted-by-term'],
    async loadChartBlocks(actor, _req, ids) {
      if (ids && !ids.includes('posted-by-term')) return {}
      return { [chartDataKey('posted-by-term')]: await readLandingChart(actor as Actor) }
    },
    sections: (data) => [
      {
        kind: 'note',
        text:
          'A charge belongs to a programme and a term, so every student enrolled ' +
          'in that programme is charged it. A charge may be for one batch (admission ' +
          'year) or one category; a student is charged the most specific line of each ' +
          'name, so "Tuition" for the 2026 batch replaces the programme\'s "Tuition". ' +
          'Give a charge a due date to make it an instalment. Waivers and payments are ' +
          'per student, from the dues list.',
      },
      ...(Array.isArray(data.p227_posted_by_term)
        ? [{
            kind: 'chart' as const, id: 'posted-by-term', title: 'Posted fees by term', type: 'bar' as const, rows: 'p227_posted_by_term', x: 'term',
            unit: 'money' as const, empty: 'No data for these filters.',
            series: [{ key: 'billedPaise', label: 'Billed' }, { key: 'collectedPaise', label: 'Collected' }, { key: 'refundedPaise', label: 'Refunded' }],
          }]
        : []),
      {
        kind: 'table',
        title: 'Charges',
        rows: 'items',
        empty: 'Nothing charged yet.',
        columns: [
          { key: 'programCode', label: 'Programme', kind: 'code' },
          { key: 'termCode', label: 'Term', kind: 'code' },
          { key: 'label', label: 'Item' },
          { key: 'admissionYear', label: 'Batch' },
          { key: 'category', label: 'Category' },
          { key: 'amountPaise', label: 'Amount', kind: 'money' },
          { key: 'dueOn', label: 'Due', kind: 'date' },
        ],
      },
      {
        kind: 'form',
        title: 'Add a charge',
        submit: 'Add charge',
        path: '/items',
        roles: [...ADMIN],
        fields: [
          { name: 'programId', label: 'Programme', kind: 'select', options: 'programs' },
          { name: 'termId', label: 'Term', kind: 'select', options: 'terms' },
          { name: 'label', label: 'Item', hint: 'e.g. Tuition, Hostel, Exam fee' },
          {
            name: 'amount',
            label: 'Amount',
            kind: 'money',
            hint: 'Rupees. 45000 or 1,234.56 both work; it is stored in paise.',
          },
          { name: 'dueOn', label: 'Due on', kind: 'date', optional: true, hint: 'For an instalment: the date it is due.' },
          { name: 'admissionYear', label: 'Batch', kind: 'number', optional: true, hint: 'Admission year, for one batch only. Leave empty for every batch.' },
          { name: 'category', label: 'Category', kind: 'select', options: 'categoryOptions', optional: true, hint: 'The category on the student profile. Leave empty for every category.' },
        ],
      },
      {
        kind: 'table',
        title: 'Late fees',
        rows: 'lateFees',
        empty: 'No late fees.',
        columns: [
          { key: 'termCode', label: 'Term', kind: 'code' },
          { key: 'afterDays', label: 'Days after the due date' },
          { key: 'amountPaise', label: 'Amount', kind: 'money' },
        ],
      },
      {
        kind: 'note',
        text:
          'A late fee is charged once for each instalment still unpaid that many days after its due date, ' +
          "and billed with the term's next issue. To waive one before it is invoiced, cancel it under Student charges.",
      },
      {
        kind: 'form',
        title: 'Add a late fee',
        submit: 'Add late fee',
        path: '/late-fees',
        roles: [...ADMIN],
        fields: [
          { name: 'termId', label: 'Term', kind: 'select', options: 'terms' },
          { name: 'afterDays', label: 'Days after the due date', kind: 'number' },
          { name: 'amount', label: 'Amount', kind: 'money' },
        ],
      },
      {
        kind: 'form',
        title: 'Remove a late fee',
        submit: 'Remove',
        path: '/late-fees/remove',
        roles: [...ADMIN],
        tone: 'danger',
        fields: [
          { name: 'lateFeeId', label: 'Late fee', kind: 'select', options: 'lateFeeOptions' },
          { name: 'reason', label: 'Reason', hint: 'At least five characters' },
        ],
      },
    ],
  },

  {
    path: '/student-charges',
    title: 'Charges on one student',
    menu: 'Student charges',
    roles: [...OFFICE],
    async load(actor, req) {
      const a = actor as Actor
      const [page, structure, cancellable] = await Promise.all([
        listStudentCharges(a, undefined, chargePage(req, 'rows')),
        listStructure(a),
        cancellableCharges(a),
      ])
      const admin = a.role === 'institution_admin' || a.role === 'super_admin'
      return {
        rows: page.rows.map((r) => ({
          ...r,
          creditText: admin && r.state === 'invoiced' ? 'Issue credit note' : '',
          creditHref: admin && r.state === 'invoiced' ? `/m/fees/charge-credit?chargeId=${r.id}` : '',
        })),
        rowsPage: { total: page.total, next: page.next },
        terms: structure.terms.map((t) => ({ value: t.id, label: `${t.code} - ${t.name}${t.isCurrent ? ' (current)' : ''}` })),
        cancellable,
      }
    },
    sections: () => [
      {
        kind: 'note',
        text:
          'A charge on one student rather than a programme -- a backlog paper, a duplicate admit card. ' +
          'Billed on the next invoice with everything else. Until then it can be cancelled; after, the way back is a waiver or a refund. ' +
          'Charges raised by another module (examinations books backlog papers) are cancelled there.',
      },
      {
        kind: 'table',
        title: 'Charges on one student',
        rows: 'rows',
        empty: 'None.',
        paging: { data: 'rowsPage', sorts: ['created'] },
        columns: [
          { key: 'student', label: 'Student' },
          { key: 'term', label: 'Term', kind: 'code' },
          { key: 'label', label: 'For' },
          { key: 'amountPaise', label: 'Amount', kind: 'money' },
          { key: 'sourceModule', label: 'Raised by' },
          { key: 'state', label: 'State', kind: 'status' },
          { key: 'cancelReason', label: 'Cancelled because' },
          { key: 'creditText', label: 'Credit', href: '{creditHref}' },
        ],
      },
      {
        kind: 'form',
        title: 'Charge a student',
        submit: 'Charge',
        path: '/charges',
        fields: [
          { name: 'studentId', label: 'Student', hint: 'Search by roll number, registration number or name.', lookup: { path: '/student-choices' } },
          { name: 'termId', label: 'Term', kind: 'select', options: 'terms' },
          { name: 'label', label: 'For', hint: 'e.g. Duplicate admit card' },
          { name: 'amount', label: 'Amount', kind: 'money', hint: 'Rupees.' },
        ],
      },
      {
        kind: 'form',
        title: 'Cancel a charge',
        submit: 'Cancel it',
        path: '/charges/cancel',
        fields: [
          { name: 'chargeId', label: 'Charge', kind: 'select', options: 'cancellable' },
          { name: 'reason', label: 'Why', kind: 'textarea', rows: 2 },
        ],
      },
    ],
  },

  {
    path: '/dues',
    title: 'Dues',
    menu: 'Dues',
    roles: [...OFFICE],
    async load(actor, req) {
      const a = actor as Actor
      const { structure, term } = await termFor(a, req)
      if (!term) return { rows: [], rowsPage: { total: 0, next: null }, terms: [], termCode: null, total: 0, defaulters: 0 }

      const [report, invoices] = await Promise.all([
        duesReport(a, term.id, duesPage(req, 'rows')),
        listInvoices(a, term.id, invoicePage(new Request('https://x/?n=1'), '')),
      ])
      return {
        termCode: report.termCode,
        termId: term.id,
        issuedCount: invoices.total,
        total: report.totalOutstandingPaise,
        overdueTotal: report.totalOverduePaise,
        defaulters: report.defaulterCount,
        notYetInvoiced: report.notYetInvoicedPaise,
        rows: report.rows.map((r) => ({
          ...r,
          who: r.studentName ?? r.studentEmail,
          overdue: r.overduePaise > 0,
        })),
        rowsPage: { total: report.total, next: report.next },
        terms: structure.terms.map((t) => ({
          label: t.code,
          href: `/m/fees/dues?termId=${t.id}`,
          active: t.id === term.id,
        })),
      }
    },
    sections: (data) => [
      { kind: 'links', title: 'Term', links: data.terms as never },
      {
        kind: 'figures',
        figures: [
          { label: 'Issued', value: String(data.issuedCount ?? 0) },
          { label: 'Owing', value: String(data.defaulters) },
          {
            label: 'Outstanding',
            value: formatPaise(Number(data.total)),
            tone: Number(data.total) > 0 ? 'due' : 'clear',
          },
          {
            label: 'Overdue',
            value: formatPaise(Number(data.overdueTotal ?? 0)),
            tone: Number(data.overdueTotal ?? 0) > 0 ? 'due' : 'clear',
          },
          { label: 'Not yet invoiced', value: formatPaise(Number(data.notYetInvoiced ?? 0)) },
        ],
      },
      {
        kind: 'note',
        text:
          'Amounts still clearing count as paid here and are flagged pending, so ' +
          'a student whose cheque is in transit is not chased. Open a student to ' +
          'record a payment, waive a charge, or confirm one against the bank.',
      },
      {
        kind: 'table',
        rows: 'rows',
        paging: { data: 'rowsPage', sorts: ['outstanding', 'name'] },
        empty: 'No charges have been raised for this term.',
        columns: [
          {
            key: 'who',
            label: 'Student',
            href: '/m/fees/student?studentId={studentId}',
          },
          { key: 'programCode', label: 'Programme', kind: 'code' },
          { key: 'payablePaise', label: 'Payable', kind: 'money' },
          { key: 'paidPaise', label: 'Paid', kind: 'money' },
          { key: 'outstandingPaise', label: 'Outstanding', kind: 'money' },
          { key: 'overduePaise', label: 'Overdue', kind: 'money', alertWhen: 'overdue' },
          { key: 'overpaidPaise', label: 'In credit', kind: 'money' },
          { key: 'notYetInvoicedPaise', label: 'Not yet invoiced', kind: 'money' },
        ],
      },
      {
        kind: 'form',
        title: "Issue this term's charges",
        note:
          'Turns the price list into money owed, for every student in the term ' +
          'at once, and posts it to the books. Safe to run again: a student ' +
          'already issued is skipped, and a charge added since goes out on its ' +
          'own supplementary entry.',
        submit: 'Issue',
        path: '/invoices',
        roles: [...ADMIN],
        fields: [{ name: 'termId', kind: 'hidden', label: '', value: String(data.termId ?? '') }],
      },
    ],
  },

  {
    path: '/student',
    title: 'Student ledger',
    roles: [...OFFICE, 'hod'],
    async load(actor, req) {
      const a = actor as Actor
      const studentId = param(req, 'studentId') ?? a.id
      const { term } = await termFor(a, req)
      if (!term) return { lines: [], payments: [], pending: [], charges: [], statement: [], statementFooter: null }

      const { ledger: l, statement: st } = await studentLedgerWithStatement(a, studentId, term.id)
      // More rows than the table can show: say so, and draw no footer that claims to total a cut list.
      const cut = st.rows.length > STATEMENT_ROWS
      const gateway = await gatewayReceiptIds(a, studentId, term.id)
      return {
        // Drawn only when it reproduces the books' balance; the tables below stand on their own.
        statement: st.reconciled ? st.rows : [],
        statementFooter: st.reconciled && !cut ? st.footer : null,
        statementCut: st.reconciled && cut ? st.rows.length : 0,
        statementClosing: st.reconciled && cut ? st.footer?.balance : '',
        statementOff: !st.reconciled,
        who: l.studentName ?? l.studentEmail,
        termCode: l.termCode,
        studentId,
        payable: l.payablePaise,
        credited: l.creditedPaise,
        paid: l.paidPaise,
        outstanding: l.outstandingPaise,
        overdue: l.overduePaise,
        overpaid: l.overpaidPaise,
        notYetInvoiced: l.notYetInvoicedPaise,
        unreconciled: l.unreconciledPaise,
        refunded: l.refundedPaise,
        invoiced: !!l.invoicedAt,
        creditNotes: l.creditNotes,
        termId: term.id,
        lines: l.lines.map((line) => ({
          ...line,
          payablePaise: line.chargedPaise - line.waivedPaise,
        })),
        charges: l.lines.map((line) => ({
          value: line.feeItemId,
          label: `${line.label} - ${formatPaise(line.chargedPaise)}`,
        })),
        payments: l.payments.map((p) => ({
          ...p,
          receiptHref: `/api/v1/modules/fees/receipt.pdf?paymentId=${p.id}`,
          status: p.status === 'voided' ? 'void' : p.status === 'bounced' ? 'returned unpaid' : p.reconciledAt ? 'confirmed' : 'pending',
          pending: p.status === 'live' && !p.reconciledAt,
        })),
        pending: l.payments
          .filter((p) => p.status === 'live' && !p.reconciledAt)
          .map((p) => ({
            value: p.id,
            label: `${p.receiptNo} - ${formatPaise(p.amountPaise)}`,
          })),
        receipts: l.payments
          .filter((p) => p.status === 'live')
          .map((p) => ({
            value: p.id,
            label: `${p.receiptNo} - ${formatPaise(p.amountPaise)}`,
          })),
        voidable: l.payments
          .filter((p) => p.status === 'live' && !gateway.has(p.id))
          .map((p) => ({
            value: p.id,
            label: `${p.receiptNo} - ${formatPaise(p.amountPaise)}`,
          })),
        cheques: l.payments
          .filter((p) => p.status === 'live' && p.method === 'cheque')
          .map((p) => ({
            value: p.id,
            label: `${p.receiptNo} - ${formatPaise(p.amountPaise)}${p.reference ? ' - ' + p.reference : ''}`,
          })),
      }
    },
    sections: (data) => [
      {
        kind: 'figures',
        title: `${data.who ?? 'Student'} - ${data.termCode ?? ''}`,
        figures: [
          { label: 'Payable', value: formatPaise(Number(data.payable ?? 0)) },
          ...(Number(data.credited ?? 0) > 0
            ? [
                {
                  label: 'Aid and credits',
                  value: formatPaise(Number(data.credited)),
                  tone: 'clear' as const,
                },
              ]
            : []),
          { label: 'Paid', value: formatPaise(Number(data.paid ?? 0)) },
          {
            label: 'Outstanding',
            value: formatPaise(Number(data.outstanding ?? 0)),
            tone: Number(data.outstanding ?? 0) > 0 ? 'due' : 'clear',
          },
          { label: 'Overdue', value: formatPaise(Number(data.overdue ?? 0)), tone: Number(data.overdue ?? 0) > 0 ? 'due' : 'clear' },
          ...(Number(data.notYetInvoiced ?? 0) > 0 ? [{ label: 'Not yet invoiced', value: formatPaise(Number(data.notYetInvoiced)) }] : []),
          ...(Number(data.overpaid ?? 0) > 0
            ? [
                {
                  label: 'In credit',
                  value: formatPaise(Number(data.overpaid)),
                  tone: 'clear' as const,
                },
              ]
            : []),
          ...(Number(data.refunded ?? 0) > 0
            ? [{ label: 'Refunded', value: formatPaise(Number(data.refunded)) }]
            : []),
        ],
      },
      ...(data.invoiced
        ? []
        : [
            {
              kind: 'note' as const,
              text:
                'These charges have not been issued for this term yet, so nothing ' +
                'here is in the books. Issue them from the dues list.',
            },
          ]),
      ...(Number(data.unreconciled ?? 0) > 0
        ? [
            {
              kind: 'note' as const,
              tone: 'warn' as const,
              text: `${formatPaise(
                Number(data.unreconciled),
              )} is recorded but not yet confirmed against the bank. It counts against what is owed, and the receipt says pending until it clears.`,
            },
          ]
        : []),
      ...(Number(data.statementCut) > 0
        ? [{ kind: 'note' as const, tone: 'warn' as const, text: `This term has ${data.statementCut} entries and the table lists the first ${STATEMENT_ROWS}, so no totals are drawn under it. The balance after every entry is ${data.statementClosing}.` }]
        : []),
      ...(data.statementOff
        ? [{ kind: 'note' as const, tone: 'warn' as const, text: 'The statement could not be matched to the books just now, so it is not shown. The tables below are unaffected.' }]
        : []),
      {
        kind: 'table',
        title: 'Statement',
        note: 'Every entry in date order. Dr is owed by the student, Cr is paid or credited; the balance reads Dr when money is owed and Cr when the student is in credit.',
        rows: 'statement',
        pageSize: STATEMENT_ROWS,
        fixedOrder: true,
        footer: 'statementFooter',
        empty: 'No entries for this term.',
        columns: [
          { key: 'date', label: 'Date', kind: 'date' },
          { key: 'particulars', label: 'Particulars' },
          { key: 'drPaise', label: 'Dr', kind: 'money' },
          { key: 'crPaise', label: 'Cr', kind: 'money' },
          { key: 'balance', label: 'Balance' },
        ],
      },
      {
        kind: 'table',
        title: 'Charges',
        rows: 'lines',
        empty: 'No charges for this term.',
        columns: [
          { key: 'label', label: 'Item' },
          { key: 'dueOn', label: 'Due', kind: 'date' },
          { key: 'chargedPaise', label: 'Charged', kind: 'money' },
          { key: 'waivedPaise', label: 'Waived', kind: 'money' },
          { key: 'payablePaise', label: 'Payable', kind: 'money' },
          { key: 'waiverReason', label: 'Reason' },
        ],
      },
      ...creditNotesSection(data),
      ...(data.upi ? [qrSection(data.upi as UpiPay)] : []),
      {
        kind: 'table',
        title: 'Payments',
        rows: 'payments',
        empty: 'Nothing received yet.',
        columns: [
          { key: 'receiptNo', label: 'Receipt', kind: 'code', href: '{receiptHref}' },
          { key: 'receivedAt', label: 'Date', kind: 'date' },
          { key: 'method', label: 'Method' },
          { key: 'amountPaise', label: 'Amount', kind: 'money' },
          { key: 'status', label: 'Status', kind: 'status', alertWhen: 'pending' },
        ],
      },
      {
        kind: 'form',
        title: 'Record a payment',
        note:
          'A receipt number is issued on saving and cannot afterwards be changed. ' +
          'Confirm it against the bank separately, below.',
        submit: 'Record payment',
        path: '/payments',
        roles: [...OFFICE],
        fields: [
          { name: 'studentId', kind: 'hidden', label: '', value: String(data.studentId ?? '') },
          { name: 'termId', kind: 'hidden', label: '', value: String(data.termId ?? '') },
          { name: 'amount', label: 'Amount', kind: 'money', hint: 'Rupees' },
          {
            name: 'method',
            label: 'Method',
            kind: 'select',
            options: [
              { value: 'cash', label: 'cash' },
              { value: 'cheque', label: 'cheque' },
              { value: 'bank_transfer', label: 'bank transfer' },
              { value: 'upi', label: 'upi' },
              { value: 'card', label: 'card' },
              { value: 'other', label: 'other' },
            ],
          },
          {
            name: 'reference',
            label: 'Reference',
            optional: true,
            hint: 'Cheque number, UPI reference, whatever identifies it on the statement',
          },
          { name: 'drawerIfsc', label: "Drawer's IFSC", optional: true, hint: 'Cheques: printed on the cheque' },
          { name: 'drawerAccount', label: "Drawer's account number", optional: true },
          { name: 'notes', label: 'Notes', optional: true },
          { name: 'offlineRef', label: 'Provisional slip number', optional: true, hint: 'Only when the payer holds a provisional slip' },
          { name: 'receivedOn', label: 'Received on', kind: 'date', optional: true, hint: 'The day on the slip. Empty means today.' },
          { name: 'allowAdvance', label: 'Record the excess as an advance', kind: 'checkbox', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Confirm against the bank',
        note: 'Which statement line this matches. Recorded on the audit trail.',
        submit: 'Confirm',
        path: '/payments/reconcile',
        roles: [...OFFICE],
        fields: [
          { name: 'paymentId', label: 'Payment', kind: 'select', options: 'pending' },
          { name: 'reason', label: 'Reason' },
        ],
      },
      {
        kind: 'form',
        title: 'Refund a payment',
        note:
          'Money going back out, against the receipt it came in on. The payment ' +
          'itself stays on the record, and never more can go back than came in.',
        submit: 'Refund',
        path: '/refunds',
        roles: [...ADMIN],
        fields: [
          { name: 'paymentId', label: 'Receipt', kind: 'select', options: 'receipts' },
          { name: 'amount', label: 'Amount', kind: 'money', hint: 'Rupees' },
          {
            name: 'method',
            label: 'Returned by',
            kind: 'select',
            optional: true,
            options: [
              { value: 'cash', label: 'cash' },
              { value: 'cheque', label: 'cheque' },
              { value: 'bank_transfer', label: 'bank transfer' },
              { value: 'upi', label: 'upi' },
              { value: 'card', label: 'card' },
              { value: 'other', label: 'other' },
            ],
          },
          { name: 'reference', label: 'Reference', optional: true },
          { name: 'reason', label: 'Reason', hint: 'At least five characters' },
        ],
      },
      {
        kind: 'form',
        title: 'Void a receipt',
        note:
          'For a receipt recorded by mistake: the wrong student, the wrong amount, entered twice. ' +
          'The receipt stays on record marked void, its entry in the books is reversed today, and ' +
          'the student and their guardians are told.',
        submit: 'Void receipt',
        path: '/payments/void',
        roles: [...ADMIN],
        fields: [
          { name: 'paymentId', label: 'Receipt', kind: 'select', options: 'voidable' },
          { name: 'reason', label: 'Reason', hint: 'At least five characters' },
        ],
      },
      {
        kind: 'form',
        title: 'Cheque returned unpaid',
        note:
          "The bank's return memo gives the date and the reason. The receipt is reversed on that date " +
          'and the amount is due again. A charge, if any, is billed when the term is next issued.',
        submit: 'Record return',
        path: '/payments/bounce',
        roles: [...OFFICE],
        fields: [
          { name: 'paymentId', label: 'Cheque', kind: 'select', options: 'cheques' },
          { name: 'bouncedOn', label: 'Returned on', kind: 'date' },
          {
            name: 'drawerIfsc',
            label: "Drawer's IFSC",
            optional: true,
            hint: 'Printed on the cheque; needed if not recorded with the receipt',
          },
          { name: 'drawerAccount', label: "Drawer's account number", optional: true },
          { name: 'charge', label: 'Bounce charge', kind: 'money', optional: true, hint: 'Rupees, at most 10,000' },
          { name: 'reason', label: "Bank's reason" },
        ],
      },
      ...(data.invoiced
        ? [
            {
              kind: 'form' as const,
              title: "Void this term's invoice",
              note:
                'For an invoice issued in error, such as to a student who was not enrolled. Nothing may be ' +
                'paid or credited against the term. The student is no longer billed; issuing the term again ' +
                'bills them afresh if they are enrolled.',
              submit: 'Void invoice',
              path: '/invoices/void',
              roles: [...ADMIN],
              fields: [
                { name: 'studentId', kind: 'hidden' as const, label: '', value: String(data.studentId ?? '') },
                { name: 'termId', kind: 'hidden' as const, label: '', value: String(data.termId ?? '') },
                { name: 'reason', label: 'Reason', hint: 'At least five characters' },
              ],
            },
          ]
        : []),
      {
        kind: 'form',
        title: 'Waive a charge',
        note:
          'A waiver cannot exceed the charge it applies to. Granting one against ' +
          'a charge already waived revises it, and both amounts go on the trail.',
        submit: 'Grant waiver',
        path: '/waivers',
        roles: [...ADMIN],
        fields: [
          { name: 'studentId', kind: 'hidden', label: '', value: String(data.studentId ?? '') },
          { name: 'feeItemId', label: 'Charge', kind: 'select', options: 'charges' },
          { name: 'amount', label: 'Amount to waive', kind: 'money', hint: 'Rupees' },
          { name: 'reason', label: 'Reason', hint: 'At least five characters' },
        ],
      },
    ],
  },

  {
    path: '/me',
    title: 'My fees',
    menu: 'My fees',
    roles: ['student'],
    async load(actor, req) {
      const a = actor as Actor
      const { structure, term } = await termFor(a, req)
      if (!term) return { lines: [], payments: [], terms: [] }

      const l = await studentLedger(a, a.id, term.id)
      return {
        upi: await upiFor(a, a.id, term.id),
        termCode: l.termCode,
        payable: l.payablePaise,
        credited: l.creditedPaise,
        paid: l.paidPaise,
        outstanding: l.outstandingPaise,
        overdue: l.overduePaise,
        overpaid: l.overpaidPaise,
        notYetInvoiced: l.notYetInvoicedPaise,
        unreconciled: l.unreconciledPaise,
        creditNotes: l.creditNotes,
        lines: l.lines.map((line) => ({
          ...line,
          payablePaise: line.chargedPaise - line.waivedPaise,
        })),
        payments: l.payments.map((p) => ({
          ...p,
          receiptHref: `/api/v1/modules/fees/receipt.pdf?paymentId=${p.id}`,
          status: p.status === 'voided' ? 'void' : p.status === 'bounced' ? 'returned unpaid' : p.reconciledAt ? 'confirmed' : 'pending',
          pending: p.status === 'live' && !p.reconciledAt,
        })),
        terms: structure.terms.map((t) => ({
          label: t.code,
          href: `/m/fees/me?termId=${t.id}`,
          active: t.id === term.id,
        })),
      }
    },
    sections: (data) => [
      { kind: 'links', title: 'Term', links: data.terms as never },
      {
        kind: 'figures',
        figures: [
          { label: 'Payable', value: formatPaise(Number(data.payable ?? 0)) },
          ...(Number(data.credited ?? 0) > 0
            ? [
                {
                  label: 'Aid and credits',
                  value: formatPaise(Number(data.credited)),
                  tone: 'clear' as const,
                },
              ]
            : []),
          { label: 'Paid', value: formatPaise(Number(data.paid ?? 0)) },
          {
            label: 'Outstanding',
            value: formatPaise(Number(data.outstanding ?? 0)),
            tone: Number(data.outstanding ?? 0) > 0 ? 'due' : 'clear',
          },
          { label: 'Overdue', value: formatPaise(Number(data.overdue ?? 0)), tone: Number(data.overdue ?? 0) > 0 ? 'due' : 'clear' },
          ...(Number(data.notYetInvoiced ?? 0) > 0 ? [{ label: 'Not yet invoiced', value: formatPaise(Number(data.notYetInvoiced)) }] : []),
          ...(Number(data.overpaid ?? 0) > 0
            ? [{ label: 'In credit', value: formatPaise(Number(data.overpaid)), tone: 'clear' as const }]
            : []),
        ],
      },
      ...(Number(data.unreconciled ?? 0) > 0
        ? [
            {
              kind: 'note' as const,
              tone: 'warn' as const,
              text: `${formatPaise(
                Number(data.unreconciled),
              )} is recorded but not yet confirmed against the bank. It counts against what you owe, and the receipt will be marked pending until it clears.`,
            },
          ]
        : []),
      {
        kind: 'table',
        title: 'Charges',
        rows: 'lines',
        empty: 'Nothing charged yet.',
        columns: [
          { key: 'label', label: 'Item' },
          { key: 'dueOn', label: 'Due', kind: 'date' },
          { key: 'chargedPaise', label: 'Charged', kind: 'money' },
          { key: 'waivedPaise', label: 'Waived', kind: 'money' },
          { key: 'payablePaise', label: 'Payable', kind: 'money' },
        ],
      },
      ...creditNotesSection(data),
      {
        kind: 'table',
        title: 'Payments',
        rows: 'payments',
        empty: 'Nothing received yet.',
        columns: [
          { key: 'receiptNo', label: 'Receipt', kind: 'code', href: '{receiptHref}' },
          { key: 'receivedAt', label: 'Date', kind: 'date' },
          { key: 'amountPaise', label: 'Amount', kind: 'money' },
          { key: 'status', label: 'Status', kind: 'status', alertWhen: 'pending' },
        ],
      },
    ],
  },

  {
    path: '/aid',
    title: 'Aid and refunds',
    menu: 'Aid',
    roles: [...ADMIN],
    async load(actor, req) {
      const a = actor as Actor
      const structure = await listStructure(a as never)
      const current = structure.terms.find((t) => t.isCurrent) ?? structure.terms[0] ?? null
      const termId = param(req, 'termId') ?? current?.id ?? null

      const [rules, awards, brackets, credits] = await Promise.all([
        listScholarships(a),
        termId ? listAwards(a, { termId }) : Promise.resolve([]),
        termId ? listRefundRules(a, termId) : Promise.resolve([]),
        termId ? listDropCredits(a, termId) : Promise.resolve([]),
      ])

      return {
        termId,
        termName: current ? `${current.code} - ${current.name}` : null,
        scholarships: rules.map((r) => ({
          ...r,
          worth:
            r.basis === 'fixed'
              ? formatPaise(r.amountPaise ?? 0)
              : `${(r.percentBps ?? 0) / 100}% of charges`,
          asks: [
            r.minCredits > 0 ? `${r.minCredits} credits` : null,
            r.minCgpa === null ? null : `${r.minCgpa} average`,
          ]
            .filter(Boolean)
            .join(', ') || 'nothing',
        })),
        awards: awards.map((w) => ({
          ...w,
          amount: formatPaise(w.amountPaise),
          held: w.status === 'awarded',
        })),
        awardedPaise: formatPaise(
          awards.filter((w) => w.status === 'awarded').reduce((n, w) => n + w.amountPaise, 0),
        ),
        brackets: brackets.map((b) => ({
          ...b,
          share: `${b.refundBps / 100}%`,
        })),
        credits: credits.map((d) => ({
          ...d,
          amount: formatPaise(d.amountPaise),
          share: `${d.refundBps / 100}%`,
        })),
        creditedPaise: formatPaise(credits.reduce((n, d) => n + d.amountPaise, 0)),
        scholarshipOptions: rules
          .filter((r) => r.isActive)
          .map((r) => ({ value: r.id, label: `${r.code} - ${r.name}` })),
        termOptions: structure.terms.map((t) => ({
          value: t.id,
          label: `${t.code} - ${t.name}`,
        })),
      }
    },
    sections: (data) => [
      {
        kind: 'note',
        text: data.termName
          ? `${String(data.termName)}. Scholarships the institution funds itself; a government or state scheme is recorded here as an award with the scheme named on it, because its eligibility lives where its rules do.`
          : 'No term yet. Aid and refunds are both worked out per term.',
      },
      {
        kind: 'figures',
        figures: [
          { label: 'Awarded this term', value: String(data.awardedPaise), tone: 'clear' },
          { label: 'Credited for drops', value: String(data.creditedPaise), tone: 'clear' },
        ],
      },
      {
        kind: 'table',
        title: 'Scholarships',
        rows: 'scholarships',
        empty: 'None defined.',
        columns: [
          { key: 'code', label: 'Code', kind: 'code' },
          { key: 'name', label: 'Name' },
          { key: 'kind', label: 'Kind' },
          { key: 'worth', label: 'Worth' },
          { key: 'asks', label: 'Asks for' },
          { key: 'isActive', label: 'Live', kind: 'bool' },
        ],
      },
      {
        kind: 'table',
        title: 'Awards this term',
        note: 'Revoking posts the reversal and keeps the row: a student who lost a scholarship and a student who never had one are different facts.',
        rows: 'awards',
        empty: 'Nothing awarded.',
        columns: [
          { key: 'studentName', label: 'Student' },
          { key: 'code', label: 'Scholarship', kind: 'code' },
          { key: 'amount', label: 'Amount' },
          { key: 'status', label: 'Status', kind: 'status' },
          { key: 'creditsAtAward', label: 'Credits then' },
          { key: 'cgpaAtAward', label: 'Average then' },
        ],
      },
      {
        kind: 'form',
        title: 'Define a scholarship',
        note: 'A fixed sum, or a share of what the student was charged. The minimums are checked against registered credits and the academic record, never entered by hand.',
        submit: 'Define',
        path: '/scholarships',
        fields: [
          { name: 'code', label: 'Code' },
          { name: 'name', label: 'Name' },
          {
            name: 'kind',
            label: 'Kind',
            kind: 'select',
            options: [
              { value: 'merit', label: 'merit' },
              { value: 'need', label: 'need' },
              { value: 'staff', label: 'staff' },
              { value: 'sport', label: 'sport' },
              { value: 'other', label: 'other' },
            ],
          },
          {
            name: 'basis',
            label: 'Basis',
            kind: 'select',
            options: [
              { value: 'fixed', label: 'fixed - a sum per term' },
              { value: 'proportional', label: 'proportional - a share of charges' },
            ],
          },
          { name: 'amountPaise', label: 'Amount', kind: 'money', optional: true },
          {
            name: 'percentBps',
            label: 'Share',
            kind: 'number',
            optional: true,
            hint: 'Basis points: 2500 is a quarter of the term charges.',
          },
          { name: 'minCredits', label: 'Minimum credits', kind: 'number', optional: true },
          { name: 'minCgpa', label: 'Minimum average', kind: 'number', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Award one',
        note: 'Refused unless the student actually qualifies, and the amount is settled and frozen when it is granted.',
        submit: 'Award',
        path: '/aid/award',
        fields: [
          {
            name: 'scholarshipId',
            label: 'Scholarship',
            kind: 'select',
            options: 'scholarshipOptions',
          },
          { name: 'studentId', label: 'Student id' },
          { name: 'termId', label: 'Term', kind: 'select', options: 'termOptions' },
          { name: 'reason', label: 'Note', optional: true },
        ],
      },
      {
        kind: 'form',
        title: 'Withdraw an award',
        submit: 'Withdraw',
        path: '/aid/revoke',
        fields: [
          { name: 'awardId', label: 'Award id' },
          { name: 'reason', label: 'Reason', hint: 'At least five characters' },
        ],
      },
      {
        kind: 'table',
        title: 'Refund brackets',
        note: 'The first bracket a drop date falls within decides it. Past every bracket, the charge is kept in full.',
        rows: 'brackets',
        empty: 'None set, so a drop returns nothing.',
        columns: [
          { key: 'throughOn', label: 'Through', kind: 'date' },
          { key: 'share', label: 'Returned' },
        ],
      },
      {
        kind: 'table',
        title: 'Credited for dropped courses',
        rows: 'credits',
        empty: 'Nothing credited.',
        columns: [
          { key: 'studentName', label: 'Student' },
          { key: 'creditsDropped', label: 'Credits' },
          { key: 'effectiveOn', label: 'Dropped', kind: 'date' },
          { key: 'share', label: 'Bracket' },
          { key: 'amount', label: 'Credited' },
        ],
      },
      {
        kind: 'form',
        title: 'Work the drops into credits',
        note: 'Once per dropped course, however many times this is run. Only tuition-style lines move: a registration fee is not returned because somebody dropped a paper.',
        submit: 'Prorate',
        path: '/drops/prorate',
        fields: [
          { name: 'termId', label: 'Term', kind: 'select', options: 'termOptions' },
          { name: 'studentId', label: 'One student only', optional: true },
        ],
      },
    ],
  },
  {
    path: '/reconciliation',
    title: 'Fee ledger against the books',
    menu: 'Reconciliation',
    roles: [...OFFICE],
    async load(actor) {
      const r = await reconciliation(actor as Actor)
      return {
        ...r,
        students: r.students.map((s) => ({ ...s, who: s.studentName ?? s.studentEmail ?? s.studentId })),
      }
    },
    sections: (data) => [
      {
        kind: 'figures',
        figures: [
          { label: 'Student ledgers', value: formatPaise(Number(data.ledgerPaise ?? 0)) },
          { label: 'Fees receivable', value: formatPaise(Number(data.booksPaise ?? 0)) },
          {
            label: 'Difference',
            value: formatPaise(Number(data.differencePaise ?? 0)),
            tone: Number(data.differencePaise ?? 0) !== 0 ? 'due' : 'clear',
          },
          { label: 'Not from a fee document', value: formatPaise(Number(data.unattributedPaise ?? 0)) },
        ],
      },
      {
        kind: 'note',
        text:
          'Every fee document posts to the fees receivable account. A difference here means the books were changed ' +
          'outside fees (a journal straight to the account) or a fee record was removed after it was posted. ' +
          'The check runs every night and tells the office when they differ.',
      },
      {
        kind: 'table',
        rows: 'students',
        empty: "Every student's ledger agrees with the books.",
        columns: [
          { key: 'who', label: 'Student', href: '/m/fees/student?studentId={studentId}' },
          { key: 'booksPaise', label: 'Books', kind: 'money' },
          { key: 'ledgerPaise', label: 'Ledger', kind: 'money' },
          { key: 'differencePaise', label: 'Difference', kind: 'money' },
        ],
      },
    ],
  },

  ...transferPages,
  ...correctionPages,
]
