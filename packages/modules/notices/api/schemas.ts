import * as z from 'zod'
import { ticked } from '@campusos/module-framework'
import { roleEnum } from '@campusos/db'
import { noticeKindEnum } from '../schema'

/**
 * Derived from the Postgres enum rather than imported from api-contracts:
 * api-contracts imports every module to compose the OpenAPI document, so a
 * module importing it back would be a cycle.
 */
const roleSchema = z.enum(roleEnum.enumValues)

const uuid = z.uuid()

export const createNoticeSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(20_000),
    kind: z.enum(noticeKindEnum.enumValues).default('announcement'),
    /** Empty means everybody in the institution. */
    audienceRoles: z.array(roleSchema).default([]),
    /** A department's notice reaches only its current members; blank or absent is the whole institution. */
    departmentId: z.preprocess((v) => (v === '' ? undefined : v), uuid.nullish()),
    expiresAt: z.iso.datetime().nullish(),
    pinned: z.preprocess(ticked, z.boolean()).default(false),
    /** Publish straight away, or leave it as a draft that notifies nobody. */
    publish: z.preprocess(ticked, z.boolean()).default(true),
    /** A document to go with it -- PDF, PNG or JPEG -- as `{ name, type, size, base64 }`. */
    attachment: z.unknown().optional(),
  })
  .meta({ id: 'NoticeCreate' })

export const attachSchema = z
  .object({
    noticeId: uuid,
    /** PDF, PNG or JPEG, as `{ name, type, size, base64 }`. */
    file: z.unknown(),
  })
  .meta({ id: 'NoticeAttach' })

export const removeAttachmentSchema = z.object({ attachmentId: uuid }).meta({ id: 'NoticeAttachmentRemove' })

export const publishNoticeSchema = z
  .object({ noticeId: uuid, queued: z.preprocess(ticked, z.boolean()).default(false) })
  .meta({ id: 'NoticePublish' })

export const withdrawNoticeSchema = z
  .object({
    noticeId: uuid,
    reason: z.string().trim().min(5).max(500),
  })
  .meta({ id: 'NoticeWithdraw' })

export const markReadSchema = z
  .object({
    /** Omit to mark the whole inbox read. */
    notificationId: uuid.nullish(),
  })
  .meta({ id: 'NotificationMarkRead' })

export const preferenceSchema = z
  .object({
    moduleId: z.string().min(1).max(40),
    muted: z.coerce.boolean(),
  })
  .strict()
  .meta({ id: 'NotificationPreference' })

export const emailPreferenceSchema = z
  .strictObject({ optedOut: z.union([z.boolean(), z.enum(['true', 'false'])]) })
  .meta({ id: 'NotificationEmailPreference' })

export const preferencesSchema = z.object({
  emailOptedOut: z.boolean(),
  categories: z.array(z.object({ moduleId: z.string(), label: z.string(), muted: z.boolean(), mandatory: z.boolean() })),
}).meta({ id: 'NotificationPreferences' })

export const mandatorySchema = z
  .object({
    moduleId: z.string().min(1).max(40),
    mandatory: z.coerce.boolean(),
    reason: z.string().trim().min(3).max(300),
  })
  .strict()
  .meta({ id: 'NotificationMandatory' })

// --- reads -----------------------------------------------------------------

export const noticeRowSchema = z
  .object({
    id: uuid,
    title: z.string(),
    body: z.string(),
    kind: z.enum(noticeKindEnum.enumValues),
    audienceRoles: z.array(z.string()),
    departmentCode: z.string().nullable(),
    pinned: z.boolean(),
    publishedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
    authorName: z.string().nullable(),
    /** How many people it was delivered to. Zero while it is a draft. Null for a reader who may not post. */
    reach: z.number().int().nullable(),
    readCount: z.number().int().nullable(),
    /** How many documents go with it. */
    files: z.number().int(),
  })
  .meta({ id: 'Notice' })

export const notificationRowSchema = z
  .object({
    id: uuid,
    moduleId: z.string(),
    title: z.string(),
    body: z.string(),
    link: z.string().nullable(),
    noticeId: uuid.nullable(),
    readAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'Notification' })

export const inboxSchema = z
  .object({
    unread: z.number().int(),
    items: z.array(notificationRowSchema),
  })
  .meta({ id: 'NotificationInbox' })

export type NoticeRow = z.infer<typeof noticeRowSchema>
export type NotificationRow = z.infer<typeof notificationRowSchema>
export type Inbox = z.infer<typeof inboxSchema>
