import * as z from 'zod'
import { CONSENT_PURPOSES } from '@campusos/db'
import { ticked } from '@campusos/module-framework'

const uuid = z.uuid()

export const claimLinkSchema = z
  .object({
    studentId: z.string().min(1),
    relation: z.string().trim().min(2).max(40),
    /** Only an administrator may name somebody else as the parent. */
    parentId: z.string().min(1).nullish(),
  })
  .meta({ id: 'ParentLinkClaim' })

export const decideLinkSchema = z
  .object({
    linkId: uuid,
    approve: z.preprocess(ticked, z.boolean()),
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'ParentLinkDecide' })

export const confirmAdultSchema = z
  .object({ linkId: uuid, keep: z.preprocess(ticked, z.boolean()) })
  .meta({ id: 'ParentLinkAdult' })

export const childConsentSchema = z
  .object({
    studentId: z.string().min(1),
    purpose: z.enum(CONSENT_PURPOSES),
    decision: z.enum(['given', 'refused', 'withdrawn']),
  })
  .meta({ id: 'ParentChildConsent' })

// --- reads -----------------------------------------------------------------

export const linkRowSchema = z
  .object({
    id: uuid,
    parentId: z.string(),
    parentName: z.string().nullable(),
    parentEmail: z.string().nullable(),
    studentId: z.string(),
    studentName: z.string().nullable(),
    studentEmail: z.string().nullable(),
    relation: z.string(),
    verifiedAt: z.string().nullable(),
    refusedReason: z.string().nullable(),
  })
  .meta({ id: 'ParentLink' })

export const childOverviewSchema = z
  .object({
    studentId: z.string(),
    studentName: z.string().nullable(),
    studentEmail: z.string().nullable(),
    /** Which modules contributed. A section absent means that module is off. */
    sections: z.array(z.string()),
    attendance: z
      .object({
        marked: z.number().int(),
        recent: z.array(
          z.object({
            courseCode: z.string(),
            markedAt: z.string(),
            method: z.string(),
          }),
        ),
      })
      .nullable(),
    results: z
      .object({
        provisional: z.boolean(),
        gpa: z.number().nullable(),
        grades: z.array(
          z.object({
            courseCode: z.string(),
            courseTitle: z.string(),
            percent: z.number(),
            label: z.string().nullable(),
            passed: z.boolean(),
          }),
        ),
      })
      .nullable(),
    fees: z
      .object({
        termCode: z.string(),
        /** The term these figures are for: a payment is reported against it. */
        termId: z.string(),
        payablePaise: z.number().int(),
        paidPaise: z.number().int(),
        outstandingPaise: z.number().int(),
        unreconciledPaise: z.number().int(),
        /** How to pay by UPI, when the institution takes it. */
        upi: z
          .object({
            vpa: z.string(),
            payee: z.string(),
            link: z.string(),
            amountPaise: z.number().int().nullable(),
            reference: z.string().nullable(),
            dynamic: z.boolean(),
          })
          .nullable(),
      })
      .nullable(),
    learning: z
      .object({
        /** Homework still due first, then the rest, as the child's own list has it. */
        items: z.array(z.object({
          postId: z.string(),
          kind: z.enum(['homework', 'diary']),
          subject: z.string(),
          title: z.string(),
          forDate: z.string(),
          dueAt: z.string().nullable(),
          dueText: z.string(),
          timeZone: z.string(),
          state: z.enum(['done', 'not_done', 'excused']).nullable(),
        })),
        /** Rows were left out of the list. */
        more: z.boolean(),
      })
      .nullable(),
    library: z
      .object({
        openCount: z.number().int(),
        outstandingFinePaise: z.number().int(),
        overdue: z.number().int(),
      })
      .nullable(),
    hostel: z
      .object({
        allocated: z.boolean(),
        blockCode: z.string().nullable(),
        roomNumber: z.string().nullable(),
        recentNights: z.array(
          z.object({
            onNight: z.string(),
            status: z.string(),
            method: z.string(),
          }),
        ),
      })
      .nullable(),
  })
  .meta({ id: 'ParentChildOverview' })

export type LinkRow = z.infer<typeof linkRowSchema>
export type ChildOverview = z.infer<typeof childOverviewSchema>

// --- guardians by invitation ------------------------------------------------

export const inviteGuardianSchema = z
  .object({
    email: z.email().trim().toLowerCase(),
    studentId: z.string().min(1),
    relation: z.string().trim().min(2).max(40),
    /** How long the link may be accepted for. The access it grants does not expire. */
    days: z.coerce.number().int().min(1).max(30).default(7),
  })
  .meta({ id: 'ParentGuardianInvite' })

export const withdrawGuardianSchema = z
  .object({
    invitationId: uuid,
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'ParentGuardianWithdraw' })
