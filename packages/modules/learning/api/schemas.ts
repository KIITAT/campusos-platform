import { z } from 'zod'

/** A datetime-local value, or an instant with an offset. */
const when = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/, 'a date and a time')
/** The database takes no NUL, and no other control character belongs in a teacher's words; a text keeps its lines. */
const oneLine = (s: string) => !/\p{Cc}/u.test(s)
const lines = (s: string) => !/(?![\t\n\r])\p{Cc}/u.test(s)
const title = z.string().trim().min(1).max(120).refine(oneLine)
/** An absent text means an empty one, and an absent link none: the host leaves empty values out (D2746). */
const body = z.string().max(4000).refine(lines).default('')
const link = z.string().trim().max(2000).optional()

export const postSchema = z.object({
  target: z.string().max(60),
  kind: z.enum(['homework', 'diary']),
  title,
  body,
  link,
  forDate: z.iso.date(),
  dueAt: when.optional(),
  timeZone: z.string().min(1).max(64),
})

export const updatePostSchema = z.object({
  postId: z.uuid(),
  revision: z.coerce.number().int().min(1),
  title,
  body,
  link,
  dueAt: when.optional(),
})

export const withdrawSchema = z.object({ postId: z.uuid(), reason: z.string().trim().min(5).max(300).refine(lines) })

const state = z.enum(['done', 'not_done', 'excused']).optional()

export const ticksSchema = z.object({
  postId: z.uuid(),
  rows: z.array(z.object({ studentId: z.string().min(1).max(200), state, wasState: state })).min(1).max(1000),
})

export const postQuerySchema = z.object({ postId: z.uuid(), studentId: z.string().min(1).max(200).optional() })
