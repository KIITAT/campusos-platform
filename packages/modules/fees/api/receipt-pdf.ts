import { PDFDocument, rgb } from 'pdf-lib'
import { pdfText, unprintable, type Weight } from '@campusos/module-framework/pdf'
import { plainPaise } from '@campusos/money'
import { rupeesInWords } from './words'

export interface ReceiptData {
  receiptNo: string
  institutionName: string
  studentName: string | null
  studentEmail: string | null
  termCode: string
  termName: string
  amountPaise: number
  method: string
  reference: string | null
  receivedAt: Date
  /** The day the books post it, in the institution's zone (set at recording). */
  receivedOn?: string | null
  reconciledAt: Date | null
  /** The institution's address and PAN, from finance's settings (ACC-30, D21). */
  address?: string | null
  pan?: string | null
  /** A voided or returned receipt is stamped so (D22). */
  status?: 'live' | 'voided' | 'bounced'
  voidedAt?: Date | null
  /** The day the reversal posted. */
  voidedOn?: string | null
  bouncedOn?: string | null
  voidReason?: string | null
  /** The fee heads as they stood when the money was received (D20). */
  breakup?: { heads: { label: string; chargedPaise: number; waivedPaise: number }[] } | null
  /** The provisional slip this receipt replaces, and the day on it (P2-34). */
  offlineRef?: string | null
  slipDay?: string | null
}

/**
 * Free text a clerk typed (a void reason, a fee head, an address line) can hold
 * a character the fonts lack. The receipt prints a ? for it rather than refuse
 * to render: the document that proves a receipt was voided must always open.
 */
function printable(s: string): string {
  for (let bad = unprintable(s); bad; bad = unprintable(s)) s = s.split(bad).join('?')
  return s
}

/** Heads printed before the rest are summed up in one line. */
const MAX_HEADS = 20

/**
 * A fee receipt. Same toolchain as the transcript, for the same reason: pure
 * JavaScript, so it renders in a serverless function and in CI alike.
 *
 * Amounts are printed with plainPaise, not the locale formatter: a receipt is a
 * document of record, and its figures should not change shape with the server's
 * locale.
 */

export async function receiptPdf(d: ReceiptData): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.setTitle(`Receipt ${d.receiptNo}`)
  doc.setProducer('CampusOS')

  // A4 portrait: the fee heads do not fit a half sheet (D22).
  const W = 595.28
  const H = 841.89
  const page = doc.addPage([W, H])
  const t = await pdfText(doc, JSON.stringify(d))
  const font: Weight = 'regular'
  const bold: Weight = 'bold'

  const ink = rgb(0.1, 0.1, 0.12)
  const faint = rgb(0.45, 0.45, 0.5)
  const M = 40
  let y = H - M

  const text = (s: string, x: number, size = 10, f: Weight = font, color = ink) =>
    t.draw(page, printable(s), { x, y, size, weight: f, color })

  text(d.institutionName || 'Institution', M, 15, bold)
  y -= 16
  for (const line of (d.address ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3)) {
    text(line, M, 8, font, faint)
    y -= 11
  }
  if (d.pan) {
    text(`PAN ${d.pan}`, M, 8, font, faint)
    y -= 11
  }
  y -= 4
  text('Fee Receipt', M, 10, font, faint)
  text(d.receiptNo, W - M - t.width(d.receiptNo, 12) - 4, 12, bold)
  y -= 24

  page.drawLine({
    start: { x: M, y: y + 6 },
    end: { x: W - M, y: y + 6 },
    thickness: 0.5,
    color: rgb(0.8, 0.8, 0.83),
  })
  y -= 18

  const row = (k: string, v: string) => {
    text(k, M, 9, font, faint)
    text(v, M + 150, 10)
    y -= 18
  }

  row('Received from', d.studentName ?? d.studentEmail ?? d.studentEmail ?? '—')
  if (d.studentEmail) row('Email', d.studentEmail)
  row('Term', `${d.termCode} — ${d.termName}`)
  row('Method', d.method.replace(/_/g, ' '))
  if (d.reference) row('Reference', d.reference)
  if (d.offlineRef) row('Replaces slip', d.slipDay ? `${d.offlineRef} of ${d.slipDay}` : d.offlineRef)
  row('Received on', d.receivedOn ?? d.receivedAt.toISOString().slice(0, 10))

  y -= 10
  text('Amount', M, 10, bold)
  const amount = `INR ${plainPaise(d.amountPaise)}`
  text(amount, M + 150, 16, bold)
  y -= 20
  text(rupeesInWords(d.amountPaise), M, 9)
  y -= 24

  const heads = d.breakup?.heads ?? []
  if (heads.length > 0) {
    text('Fee heads for the term', M, 9, bold)
    y -= 16
    for (const h of heads.slice(0, MAX_HEADS)) {
      text(h.label, M, 9)
      text(`INR ${plainPaise(h.chargedPaise - h.waivedPaise)}`, M + 300, 9)
      y -= 14
    }
    if (heads.length > MAX_HEADS) {
      text(`and ${heads.length - MAX_HEADS} more`, M, 9, font, faint)
      y -= 14
    }
    text('Term total', M, 9, bold)
    text(`INR ${plainPaise(heads.reduce((n, h) => n + h.chargedPaise - h.waivedPaise, 0))}`, M + 300, 9, bold)
    y -= 24
  }

  const reason = (d.voidReason ?? '').slice(0, 120)
  if (d.status === 'voided') {
    text(`VOID: cancelled on ${d.voidedOn ?? (d.voidedAt ?? new Date()).toISOString().slice(0, 10)}. ${reason}`, M, 10, bold, rgb(0.7, 0.1, 0.1))
  } else if (d.status === 'bounced') {
    text(`CHEQUE RETURNED UNPAID on ${d.bouncedOn ?? ''}. ${reason}`, M, 10, bold, rgb(0.7, 0.1, 0.1))
  } else if (d.reconciledAt) {
    // Stated plainly: an unreconciled payment is a claim, not cleared funds, and
    // a receipt that hides that is the one an institution regrets issuing.
    text(
      `Reconciled on ${d.reconciledAt.toISOString().slice(0, 10)}`,
      M,
      9,
      font,
      rgb(0.1, 0.45, 0.2),
    )
  } else {
    text(
      'Pending reconciliation — subject to clearance of funds',
      M,
      9,
      bold,
      rgb(0.6, 0.4, 0),
    )
  }
  y -= 24

  text('Computer generated by CampusOS. No signature required.', M, 7, font, faint)

  return doc.save()
}
