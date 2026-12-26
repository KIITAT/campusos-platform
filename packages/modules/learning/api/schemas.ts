import { z } from 'zod'
import { ticked } from '@campusos/module-framework'

/** A datetime-local value, or an instant with an offset. */
const when = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/, 'a date and a time')
/** The database takes no NUL, and no other control character belongs in a teacher's words; a text keeps its lines. */
const oneLine = (s: string) => !/\p{Cc}/u.test(s)
const lines = (s: string) => !/(?![\t\n\r])\p{Cc}/u.test(s)
const title = z.string().trim().min(1).max(120).refine(oneLine)
/** A form sends each line break as CR LF: it becomes one character before the length is counted (NEW-2228). */
const typed = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (typeof v === 'string' ? v.replaceAll('\r\n', '\n') : v), schema)
/** An absent text means an empty one, and an absent link none: the host leaves empty values out (D2746). */
const body = typed(z.string().max(4000).refine(lines).default(''))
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
  accepts: z.enum(['none', 'text']).optional(),
  cutoffAt: when.optional(),
})

export const updatePostSchema = z.object({
  postId: z.uuid(),
  revision: z.coerce.number().int().min(1),
  title,
  body,
  link,
  dueAt: when.optional(),
  accepts: z.enum(['none', 'text']).optional(),
  cutoffAt: when.optional(),
})

export const withdrawSchema = z.object({ postId: z.uuid(), reason: z.string().trim().min(5).max(300).refine(lines) })

const state = z.enum(['done', 'not_done', 'excused']).optional()

export const ticksSchema = z.object({
  postId: z.uuid(),
  rows: z.array(z.object({ studentId: z.string().min(1).max(200), state, wasState: state })).min(1).max(1000),
})

export const postQuerySchema = z.object({ postId: z.uuid(), studentId: z.string().min(1).max(200).optional() })

const reason = z.string().trim().min(5).max(300).refine(lines)

export const handInSchema = z.object({
  postId: z.uuid(),
  /** The newest hand-in's time as the page showed it; absent when it showed none (NEW-2229). */
  handedInAt: z.iso.datetime().optional(),
  /** The attempt the page's box writes: one more than a returned one, which the time alone does not tell apart. */
  attempt: z.coerce.number().int().min(1).default(1),
  body: typed(z.string().max(10_000).refine(lines).refine((s) => s.trim().length > 0, 'Write something first.')),
})

export const returnSchema = z.object({
  submissionId: z.uuid(),
  /** The hand-in time the page showed, so a text nobody has read is never returned. */
  handedInAt: z.iso.datetime(),
  feedback: typed(z.string().trim().max(4000).refine(lines).optional()),
  again: z.preprocess(ticked, z.boolean()).default(false),
})

export const extensionSchema = z.object({ postId: z.uuid(), studentId: z.string().min(1).max(200), dueAt: when, reason })

export const submissionQuerySchema = z.object({ submissionId: z.uuid() })

const reasonText = z.string().trim().min(5).max(300).refine(lines)
const trainingFields = {
  title,
  body,
  link,
  finish: z.enum(['self', 'recorded']),
  days: z.coerce.number().int().min(1).max(365),
}
export const addTrainingSchema = z.object(trainingFields)
/** `wasFinish` and `wasDays` are what the form showed: the two fields that do not raise the version (NEW-2421). */
export const changeTrainingSchema = z.object({ trainingId: z.uuid(), revision: z.coerce.number().int().min(1), wasFinish: trainingFields.finish, wasDays: trainingFields.days, ...trainingFields })
export const closeTrainingSchema = z.object({ trainingId: z.uuid(), reason: reasonText })
export const trainingIdSchema = z.object({ trainingId: z.uuid() })

const yesNo = z.enum(['yes', 'no'])
export const assignSchema = z.object({
  trainingId: z.uuid(),
  /** `all`, `department:<name>`, `designation:<name>`, or `new` for the stored groups. */
  group: z.string().max(220),
  dueOn: z.iso.date().optional(),
  again: yesNo.default('no'),
  later: yesNo.default('yes'),
})
const personId = z.string().regex(/^(staff:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|user:[^\s]{1,200})$/i)
export const assignPeopleSchema = z.object({ trainingId: z.uuid(), ids: z.array(personId).min(1).max(500) })

export const finishTrainingSchema = z.object({ enrolmentId: z.uuid(), revision: z.coerce.number().int().min(1) })
export const recordTrainingSchema = z.object({
  trainingId: z.uuid(),
  completedOn: z.iso.date(),
  note: typed(z.string().trim().max(300).refine(lines).optional()),
  rows: z.array(z.object({ enrolmentId: z.uuid(), done: z.preprocess(ticked, z.boolean()).default(false) })).min(1).max(1000),
})
export const cancelEnrolmentsSchema = z.object({ ids: z.array(z.uuid()).min(1).max(500), reason: reasonText })

/** The file itself is read and checked by `cleanFile`. */
export const addFileSchema = z.object({ postId: z.uuid(), file: z.unknown() })
export const removeFileSchema = z.object({ fileId: z.string().max(60) })
export const switchesSchema = z.object({ teacherFiles: z.enum(['on', 'off']) })
export const spaceSchema = z.object({
  quotaMb: z.coerce.number().int().refine((n) => n === 0 || (n >= 100 && n <= 51_200), '0, or 100 to 51,200'),
  backups: z.enum(['yes', 'no']).default('no'),
})

const position = z.coerce.number().int().min(1).max(999)
/** A page's text, or a link's short note; which of the two it is decides the length (P2-39 e). */
const material = typed(z.string().max(20_000).refine(lines).default(''))
export const addUnitSchema = z.object({ target: z.string().max(60), title })
export const changeUnitSchema = z.object({ unitId: z.uuid(), title, position })
export const removeUnitSchema = z.object({ unitId: z.uuid() })
export const addItemSchema = z.object({ unitId: z.uuid(), kind: z.enum(['page', 'link']), title, body: material, link })
export const changeItemSchema = z.object({ itemId: z.uuid(), revision: z.coerce.number().int().min(1), title, body: material, link, position })
export const removeItemSchema = z.object({ itemId: z.uuid() })
export const confirmReadSchema = z.object({ itemId: z.uuid(), revision: z.coerce.number().int().min(1) })
