import { formatPaise } from '@campusos/money'
import { flag, param, type PluginPage } from '@campusos/module-framework'
import { qrSection, type UpiPay } from '@campusos/module-fees/api'
import { listRow } from '@campusos/module-learning/api'
import {
  childConsents,
  childFeeDesk,
  childOverview,
  listGuardianInvites,
  listLinks,
  myChildren,
  myGuardians,
  type Actor,
} from './api'

const ADMIN = ['institution_admin', 'super_admin'] as const

const PURPOSE_LABEL: Record<string, string> = { privacy_notice: 'Privacy notice', care_self_checks: 'Counselling self-checks', apaar: 'APAAR ID', hostel_presence: 'Hostel presence (library and class status, curfew alerts)' }

export const pages: PluginPage[] = [
  {
    path: '/',
    title: 'My children',
    menu: 'My children',
    roles: ['parent'],
    async load(actor, req) {
      const a = actor as Actor
      const claims = await myChildren(a)
      const verified = claims.filter((c) => c.verifiedAt && !c.lapsed)
      const lapsed = claims.filter((c) => c.lapsed)
      const wanted = param(req, 'studentId')
      const chosen = verified.find((c) => c.studentId === wanted) ?? verified[0]
      const child = chosen ? await childOverview(a, chosen.studentId) : null
      // A choice is the guardian's for a student under 18; for an adult the link has lapsed and no row is read.
      const consents = chosen ? await childConsents(a, chosen.studentId).catch(() => []) : []
      const desk = chosen && child?.fees ? await childFeeDesk(a, chosen.studentId) : null

      return {
        waiting: claims.length > 0 && verified.length === 0 && lapsed.length === 0,
        lapsed: lapsed.map((c) => c.studentName ?? c.studentEmail ?? c.studentId),
        refused: claims.find((c) => c.refusedReason)?.refusedReason ?? null,
        children: verified.map((c) => ({
          label: c.studentName ?? c.studentEmail ?? c.studentId,
          href: `/m/parents?studentId=${c.studentId}`,
          active: c.studentId === chosen?.studentId,
        })),
        // A message can outlive the tie it was sent for. A claim that waits or has lapsed has its own words.
        gone: Boolean(wanted) && !claims.some((c) => c.studentId === wanted),
        studentId: chosen?.studentId ?? null,
        consentRows: consents.map((c) => ({
          purpose: PURPOSE_LABEL[c.purpose] ?? c.purpose,
          decision: c.decision,
          basis: c.basis ? c.basis.replace(/_/g, ' ') : '',
          on: c.recordedAt ? c.recordedAt.toISOString().slice(0, 10) : '',
        })),
        name: child?.studentName ?? null,
        homework: (child?.learning?.items ?? []).map((i) => ({ ...listRow(i), studentId: chosen!.studentId })),
        homeworkLeftOut: child?.learning?.more ?? false,
        sections: child?.sections ?? [],
        grades: child?.results?.grades ?? [],
        provisional: child?.results?.provisional ?? false,
        gpa: child?.results?.gpa ?? null,
        attendance: child?.attendance?.marked ?? null,
        recent: child?.attendance?.recent ?? [],
        fees: child?.fees ?? null,
        upi: child?.fees?.upi ?? null,
        feeTermId: child?.fees?.termId ?? null,
        accountOptions: desk?.accounts ?? [],
        feeClaims: (desk?.claims ?? []).map((c) => ({ ...c, submitted: c.submittedAt.toISOString().slice(0, 10) })),
        library: child?.library ?? null,
        hostel: child?.hostel ?? null,
      }
    },
    sections: (data) => [
      ...(data.gone ? [{ kind: 'note' as const, tone: 'warn' as const, text: "You no longer have access to that child's page." }] : []),
      { kind: 'links', title: 'Child', links: data.children as never },
      ...(((data.lapsed as string[]) ?? []).length > 0
        ? [
            {
              kind: 'note' as const,
              tone: 'warn' as const,
              text: `Your access ended when this student turned 18: ${(data.lapsed as string[]).join(', ')}. They can renew it from their own account.`,
            },
          ]
        : []),
      ...(data.waiting
        ? [
            {
              kind: 'note' as const,
              tone: 'warn' as const,
              text:
                'Your claim is with the institution. Nothing is visible until they ' +
                'have verified who you are — that check is the point of it.' +
                (data.refused ? ` One was refused: ${String(data.refused)}` : ''),
            },
          ]
        : []),
      ...(((data.sections as string[]) ?? []).length === 0 && !data.waiting
        ? [
            {
              kind: 'note' as const,
              text:
                'This institution has not enabled any of the modules this portal ' +
                'reads from, so there is nothing to show yet.',
            },
          ]
        : []),
      ...(data.homeworkLeftOut
        ? [{ kind: 'note' as const, text: 'Older entries are not shown. Homework that is still due comes first.' }]
        : []),
      ...(data.studentId && ((data.sections as string[]) ?? []).includes('learning')
        ? [{ kind: 'links' as const, links: [{ label: 'Material', href: `/m/learning/material?studentId=${data.studentId}` }] }]
        : []),
      ...(((data.sections as string[]) ?? []).includes('learning')
        ? [
            {
              kind: 'table' as const,
              title: 'Homework and diary',
              rows: 'homework',
              empty: 'Nothing set in the last two weeks.',
              fixedOrder: true,
              columns: [
                { key: 'title', label: 'Title', href: '/m/learning/item?postId={postId}&studentId={studentId}' },
                { key: 'due', label: 'Due' },
                { key: 'state', label: 'State' },
                { key: 'subject', label: 'Subject' },
              ],
            },
          ]
        : []),
      ...(data.fees
        ? [
            {
              kind: 'figures' as const,
              title: 'Fees',
              figures: [
                {
                  label: 'Payable',
                  value: formatPaise((data.fees as { payablePaise: number }).payablePaise),
                },
                {
                  label: 'Paid',
                  value: formatPaise((data.fees as { paidPaise: number }).paidPaise),
                },
                {
                  label: 'Outstanding',
                  value: formatPaise(
                    (data.fees as { outstandingPaise: number }).outstandingPaise,
                  ),
                  tone:
                    (data.fees as { outstandingPaise: number }).outstandingPaise > 0
                      ? ('due' as const)
                      : ('clear' as const),
                },
              ],
            },
          ]
        : []),
      ...(data.fees && data.upi ? [qrSection(data.upi as UpiPay)] : []),
      ...(data.fees && (data.accountOptions as unknown[]).length > 0
        ? [
            {
              kind: 'form' as const,
              title: 'Report a payment',
              note: 'Paid by UPI, RTGS, NEFT or IMPS, or deposited a cheque at the bank? Tell the accounts office, exactly as the bank shows it. They find it on the bank statement and turn it into a receipt.',
              submit: 'Submit',
              path: '/fee-claims',
              fields: [
                { name: 'studentId', label: 'Child', kind: 'hidden' as const, value: String(data.studentId ?? '') },
                { name: 'termId', label: 'Term', kind: 'hidden' as const, value: String(data.feeTermId ?? '') },
                { name: 'accountId', label: 'Paid into', kind: 'select' as const, options: 'accountOptions' },
                {
                  name: 'mode',
                  label: 'How',
                  kind: 'radio' as const,
                  options: [
                    { value: 'upi', label: 'UPI' },
                    { value: 'neft', label: 'NEFT' },
                    { value: 'rtgs', label: 'RTGS' },
                    { value: 'imps', label: 'IMPS' },
                    { value: 'cheque', label: 'Cheque deposited at the bank' },
                  ],
                  value: 'upi',
                },
                { name: 'transferredOn', label: 'Date of the payment', kind: 'date' as const },
                { name: 'amount', label: 'Amount', kind: 'money' as const, hint: 'Rupees, exactly as paid.' },
                {
                  name: 'utr',
                  label: 'UTR, UPI reference or cheque number',
                  hint: 'UPI: the 12-digit reference the UPI app shows. Cheque: the 6-digit number. Transfers: the UTR on the bank’s confirmation.',
                },
                { name: 'remitterBank', label: 'Bank paid from' },
                { name: 'remitterBranch', label: 'Branch', optional: true },
                { name: 'remitterIfsc', label: 'Bank’s IFSC', optional: true, hint: 'Cheques: the IFSC printed on the cheque' },
                { name: 'drawerAccount', label: 'Cheque’s account number', optional: true, hint: 'Cheques only: printed at the bottom of the cheque' },
                { name: 'accountHolder', label: 'Paid from the account of' },
                { name: 'contactPhone', label: 'Phone, if the office needs to ask' },
              ],
            },
            {
              kind: 'table' as const,
              title: 'Payments reported',
              rows: 'feeClaims',
              empty: 'Nothing reported yet.',
              columns: [
                { key: 'submitted', label: 'Reported' },
                { key: 'term', label: 'Term', kind: 'code' as const },
                { key: 'modeText', label: 'How' },
                { key: 'transferredOn', label: 'Paid on' },
                { key: 'amount', label: 'Amount' },
                { key: 'utr', label: 'Reference', kind: 'code' as const },
                { key: 'status', label: 'State', kind: 'status' as const },
                { key: 'receiptNo', label: 'Receipt', kind: 'code' as const },
                { key: 'decisionNote', label: 'Note' },
              ],
            },
          ]
        : []),
      ...(data.provisional
        ? [
            {
              kind: 'note' as const,
              tone: 'warn' as const,
              text:
                'Provisional: some courses have no published results yet, so these ' +
                'figures cover only what has been published.',
            },
          ]
        : []),
      ...(((data.grades as unknown[]) ?? []).length > 0
        ? [
            {
              kind: 'table' as const,
              title: data.gpa === null ? 'Results' : `Results — GPA ${data.gpa}`,
              rows: 'grades',
              columns: [
                { key: 'courseCode', label: 'Course', kind: 'code' as const },
                { key: 'courseTitle', label: 'Title' },
                { key: 'percent', label: '%' },
                { key: 'label', label: 'Grade' },
              ],
            },
          ]
        : []),
      ...(data.attendance !== null
        ? [
            {
              kind: 'table' as const,
              title: `Attendance — ${data.attendance} classes marked present`,
              rows: 'recent',
              empty: 'Nothing marked yet.',
              columns: [
                { key: 'courseCode', label: 'Course', kind: 'code' as const },
                { key: 'markedAt', label: 'When', kind: 'date' as const },
                { key: 'method', label: 'How' },
              ],
            },
          ]
        : []),
      ...(data.library
        ? [
            {
              kind: 'note' as const,
              text: `Library: ${(data.library as { openCount: number }).openCount} books out${
                (data.library as { overdue: number }).overdue > 0
                  ? `, ${(data.library as { overdue: number }).overdue} overdue`
                  : ''
              }.`,
            },
          ]
        : []),
      ...(data.hostel && (data.hostel as { allocated: boolean }).allocated
        ? [
            {
              kind: 'note' as const,
              text: `Hostel: room ${(data.hostel as { blockCode: string }).blockCode}-${
                (data.hostel as { roomNumber: string }).roomNumber
              }.`,
            },
          ]
        : []),
      ...(data.studentId
        ? [
            {
              kind: 'table' as const,
              title: 'Choices you have made for this child',
              rows: 'consentRows',
              empty: 'Nothing asked yet.',
              columns: [
                { key: 'purpose', label: 'For' },
                { key: 'decision', label: 'Decision' },
                { key: 'basis', label: 'Recorded as' },
                { key: 'on', label: 'On' },
              ],
            },
            {
              kind: 'form' as const,
              title: 'Give, refuse or withdraw a consent',
              note: 'A refusal of the APAAR ID removes any ID already saved. You can change your mind later.',
              submit: 'Record',
              path: '/consents',
              fields: [
                { name: 'studentId', label: '', kind: 'hidden' as const, value: String(data.studentId) },
                {
                  name: 'purpose',
                  label: 'For',
                  kind: 'radio' as const,
                  value: 'apaar',
                  options: Object.entries(PURPOSE_LABEL).map(([value, label]) => ({ value, label })),
                },
                {
                  name: 'decision',
                  label: 'Decision',
                  kind: 'radio' as const,
                  value: 'given',
                  options: [
                    { value: 'given', label: 'Give' },
                    { value: 'refused', label: 'Refuse' },
                    { value: 'withdrawn', label: 'Withdraw' },
                  ],
                },
              ],
            },
          ]
        : []),
      {
        kind: 'form',
        title: 'Add a child',
        note:
          'The institution verifies the link before anything appears. Ask the ' +
          'office for the student id if you do not have it.',
        submit: 'Claim',
        path: '/links',
        fields: [
          { name: 'studentId', label: 'Student' },
          { name: 'relation', label: 'Relation', hint: 'e.g. father, mother, guardian' },
        ],
      },
    ],
  },

  {
    path: '/access',
    title: 'Who can see my record',
    menu: 'Guardian access',
    roles: ['student'],
    async load(actor) {
      const rows = await myGuardians(actor as Actor)
      return {
        rows: rows.map((r) => ({
          linkId: r.linkId,
          who: r.parentName ?? r.parentEmail ?? r.linkId,
          relation: r.relation,
          state: r.lapsed ? 'ended at 18 until you renew it' : r.kept ? 'kept by you' : 'active',
        })),
        decidable: rows.filter((r) => r.adult).map((r) => ({ value: r.linkId, label: `${r.parentName ?? r.parentEmail ?? r.linkId} (${r.relation})` })),
      }
    },
    sections: (data) => [
      {
        kind: 'note' as const,
        text: 'When you turn 18 a parent or guardian can see your record only if you say so. Keep or end each one here.',
      },
      {
        kind: 'table' as const,
        title: 'Guardians linked to you',
        rows: 'rows',
        empty: 'No guardian is linked to you.',
        columns: [
          { key: 'who', label: 'Guardian' },
          { key: 'relation', label: 'Relation' },
          { key: 'state', label: 'Access' },
        ],
      },
      ...(((data.decidable as unknown[]) ?? []).length > 0
        ? [
            {
              kind: 'form' as const,
              title: 'Keep or end a guardian’s access',
              submit: 'Save',
              path: '/links/adult',
              fields: [
                { name: 'linkId', label: 'Guardian', kind: 'select' as const, options: 'decidable' },
                {
                  name: 'keep',
                  label: 'Access',
                  kind: 'radio' as const,
                  value: 'true',
                  options: [
                    { value: 'true', label: 'Keep' },
                    { value: 'false', label: 'End' },
                  ],
                },
              ],
            },
          ]
        : []),
    ],
  },

  {
    path: '/links',
    title: 'Parent links',
    menu: 'Parent links',
    roles: [...ADMIN],
    async load(actor, req) {
      const a = actor as Actor
      const [pending, all] = await Promise.all([
        listLinks(a, true),
        listLinks(a, flag(req, 'x') ? true : false),
      ])
      const row = (l: (typeof all)[number]) => ({
        ...l,
        parent: l.parentName ?? l.parentEmail,
        student: l.studentName ?? l.studentEmail,
        state: l.verifiedAt ? 'verified' : l.refusedReason ? 'refused' : 'awaiting',
        waiting: !l.verifiedAt && !l.refusedReason,
      })
      return {
        pending: pending.map(row),
        all: all.map(row),
        pendingOptions: pending.map((l) => ({
          value: l.id,
          label: `${l.parentName ?? l.parentEmail} - ${l.studentName ?? l.studentEmail} (${l.relation})`,
        })),
        verifiedOptions: all
          .filter((l) => l.verifiedAt)
          .map((l) => ({
            value: l.id,
            label: `${l.parentName ?? l.parentEmail} - ${l.studentName ?? l.studentEmail}`,
          })),
      }
    },
    sections: () => [
      {
        kind: 'note',
        text:
          'A claim shows a parent nothing until it is verified here, and verifying ' +
          'grants sight of a child’s attendance, results and fees — so it is ' +
          'audited either way.',
      },
      {
        kind: 'table',
        title: 'Awaiting verification',
        rows: 'pending',
        empty: 'Nothing waiting.',
        columns: [
          { key: 'parent', label: 'Parent' },
          { key: 'student', label: 'Student' },
          { key: 'relation', label: 'Relation' },
          { key: 'state', label: 'Status', kind: 'status', alertWhen: 'waiting' },
        ],
      },
      {
        kind: 'form',
        title: 'Decide',
        submit: 'Record decision',
        path: '/links/decide',
        fields: [
          { name: 'linkId', label: 'Claim', kind: 'select', options: 'pendingOptions' },
          {
            name: 'approve',
            label: 'Decision',
            kind: 'select',
            options: [
              { value: 'true', label: 'verify' },
              { value: 'false', label: 'refuse' },
            ],
          },
          { name: 'reason', label: 'Reason', hint: 'At least five characters' },
        ],
      },
      {
        kind: 'form',
        title: 'Register a link directly',
        note:
          'Registering it here counts as verifying it: the office has already ' +
          'checked who is standing in front of them.',
        submit: 'Register',
        path: '/links',
        fields: [
          { name: 'parentId', label: 'Parent' },
          { name: 'studentId', label: 'Student' },
          { name: 'relation', label: 'Relation' },
        ],
      },
      {
        kind: 'table',
        title: 'Everything on record',
        rows: 'all',
        empty: 'Nothing on record.',
        columns: [
          { key: 'parent', label: 'Parent' },
          { key: 'student', label: 'Student' },
          { key: 'state', label: 'Status', kind: 'status' },
          { key: 'refusedReason', label: 'Reason' },
        ],
      },
      {
        kind: 'form',
        title: 'Withdraw a link',
        note:
          'Sight is withdrawn immediately. Usually a custody or safeguarding ' +
          'decision, so the reason is part of the record.',
        submit: 'Withdraw',
        path: '/links/revoke',
        fields: [
          { name: 'linkId', label: 'Link', kind: 'select', options: 'verifiedOptions' },
          { name: 'reason', label: 'Reason' },
        ],
      },
    ],
  },

  {
    path: '/guardians',
    title: 'Guardians',
    menu: 'Guardians',
    roles: [...ADMIN],
    async load(actor) {
      const a = actor as Actor
      const invites = await listGuardianInvites(a)
      return {
        invites: invites.map((i) => ({ ...i, open: i.state === 'open' })),
        liveOptions: invites
          .filter((i) => i.state === 'open' || i.state === 'accepted')
          .map((i) => ({ value: i.id, label: `${i.email} (${i.state}): ${i.children}` })),
      }
    },
    sections: () => [
      {
        kind: 'note',
        text:
          'A guardian signs in at their own address, which the institution’s email domain ' +
          'would never admit. So the office names the address and the child, and sends the link ' +
          'it is given. Accepting it lets that address -- and only that address -- sign in, with ' +
          'Google or an emailed sign-in link; a forwarded link admits nobody else. The child is ' +
          'linked, already verified, the first time the guardian arrives.',
      },
      {
        kind: 'form',
        title: 'Invite a guardian',
        note: 'The link is shown once, after you submit. Inviting the same address again for another child sends one link covering both.',
        submit: 'Create invitation',
        path: '/guardians/invite',
        fields: [
          { name: 'email', label: 'Guardian’s email address' },
          { name: 'studentId', label: 'Child', hint: 'Search by roll number, registration number or name.', lookup: { path: '/student-choices' } },
          { name: 'relation', label: 'Relation', hint: 'mother, father, guardian...' },
          { name: 'days', label: 'Days to accept', kind: 'number', value: '7', hint: '1 to 30' },
        ],
      },
      {
        kind: 'table',
        title: 'Invitations',
        rows: 'invites',
        empty: 'No guardians invited yet.',
        columns: [
          { key: 'email', label: 'Address' },
          { key: 'children', label: 'For' },
          { key: 'state', label: 'Status', kind: 'status' },
          { key: 'expiresAt', label: 'Accept by', kind: 'date', alertWhen: 'open' },
          { key: 'acceptedAt', label: 'Accepted', kind: 'when' },
          { key: 'signedIn', label: 'Signed in', kind: 'bool' },
          { key: 'revokeReason', label: 'Withdrawn because' },
        ],
      },
      {
        kind: 'form',
        title: 'Withdraw a guardian',
        note:
          'Before acceptance the link simply stops working. After, access ends now: the ' +
          'children are unlinked, the account is suspended and signed out. Audited.',
        submit: 'Withdraw',
        path: '/guardians/withdraw',
        fields: [
          { name: 'invitationId', label: 'Invitation', kind: 'select', options: 'liveOptions' },
          { name: 'reason', label: 'Reason', hint: 'At least five characters' },
        ],
      },
    ],
  },
]
