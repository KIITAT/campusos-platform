import * as z from 'zod'

/** PostgreSQL text cannot hold a NUL byte: refused here, not as a database error. */
const text = (max: number) => z.string().max(max).refine((v) => !v.includes('\u0000'), 'Remove the invisible character.')
const wallClock = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Give a date and a time.')
const formBoolean = z.union([z.boolean(), z.enum(['true', 'on', 'false'])]).transform((v) => v === true || v === 'true' || v === 'on')
const title = text(140).trim().min(1)
/** A form sends an untouched field as an empty text: that means "not given". */
const optional = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema.optional())
/** A class (its students, its parents, or both) and one student's parents. */
const families = { sectionId: optional(text(64)), students: formBoolean.optional(), parents: formBoolean.optional(), studentId: optional(text(200)) }

export const createSchema = z.object({
  title, note: text(1000).optional(), link: text(2000).min(1), startsAt: wallClock, endsAt: wallClock,
  emails: text(4000).optional(), allStaff: formBoolean.optional(), ...families,
})
export const updateSchema = z.object({
  meetingId: z.string(), title: optional(title), note: optional(text(1000)), link: optional(text(2000)),
  startsAt: optional(wallClock), endsAt: optional(wallClock),
})
export const meetingIdSchema = z.object({ meetingId: z.string() })
export const inviteSchema = z.object({ meetingId: z.string(), emails: text(4000).optional(), allStaff: formBoolean.optional(), ...families })
export const uninviteSchema = z.object({ inviteId: z.string() })
export const settingsSchema = z.object({ timeZone: text(64).min(1) })
