import * as z from 'zod'

const id = z.string().min(1).max(200)
const blank = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v)
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blank, schema.optional())
const name = z.string().trim().min(1).max(80)
const topic = optional(z.string().trim().max(250))

export const createSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('channel'), name, topic }),
  z.strictObject({ kind: z.literal('private_channel'), name, topic }),
  z.strictObject({ kind: z.literal('dm'), userId: id }),
  z.strictObject({ kind: z.literal('group'), userIds: z.array(id).max(60) }),
  z.strictObject({ kind: z.literal('guardian'), studentId: id, staffId: optional(id), parentId: optional(id) }),
])
export const conversationIdSchema = z.strictObject({ conversationId: z.uuid() })
export const membersSchema = z.strictObject({ conversationId: z.uuid(), userIds: z.array(id).min(1).max(20) })
export const memberSchema = z.strictObject({ conversationId: z.uuid(), userId: id })
export const updateSchema = z.strictObject({ conversationId: z.uuid(), name: optional(name), topic: optional(z.string().trim().max(250)), archived: z.boolean().optional() })
export const browseSchema = z.strictObject({ q: optional(z.string().trim().max(80)) })
export const contactsSchema = z.strictObject({ studentId: optional(id), q: optional(z.string().trim().max(80)) })

const blankBody = z.string().max(20_000)
/** Each file is checked by the operation (count, total size, type) so that its answer is the fixed code of decision 1989. */
export const sendSchema = z.strictObject({ conversationId: z.uuid(), body: blankBody, threadRootId: optional(z.uuid()), files: z.array(z.unknown()).optional() })
export const listMessagesSchema = z.strictObject({
  conversationId: z.uuid(), threadRootId: optional(z.uuid()),
  after: optional(z.coerce.number().int().min(0)), before: optional(z.coerce.number().int().min(1)), limit: optional(z.coerce.number().int().min(1).max(100)),
})
export const editSchema = z.strictObject({ messageId: z.uuid(), body: blankBody })
export const messageIdSchema = z.strictObject({ messageId: z.uuid() })
export const readSchema = z.strictObject({ conversationId: z.uuid(), seq: z.coerce.number().int().min(0) })
export const searchSchema = z.strictObject({ q: z.string().trim().min(2).max(200) })
export const attachmentSchema = z.strictObject({ id: z.uuid() })
export const settingsSchema = z.strictObject({ retentionDays: z.coerce.number().int().min(30).max(3650) })
export const reviewListSchema = z.strictObject({ page: optional(z.coerce.number().int().min(1).max(10_000)) })
export const reviewMessagesSchema = z.strictObject({ conversation: z.uuid(), before: optional(z.coerce.number().int().min(1)) })
export const exportSchema = z.strictObject({ conversation: z.uuid() })
