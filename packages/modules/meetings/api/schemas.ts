import * as z from 'zod'

/** PostgreSQL text cannot hold a NUL byte: refused here, not as a database error. */
const text = (max: number) => z.string().max(max).refine((v) => !v.includes('\u0000'), 'Remove the invisible character.')
const wallClock = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Give a date and a time.')
const formBoolean = z.union([z.boolean(), z.enum(['true', 'on', 'false'])]).transform((v) => v === true || v === 'true' || v === 'on')
const title = text(140).trim().min(1)

export const createSchema = z.object({
  title, note: text(1000).optional(), link: text(2000).min(1), startsAt: wallClock, endsAt: wallClock,
  emails: text(4000).optional(), allStaff: formBoolean.optional(),
})
export const settingsSchema = z.object({ timeZone: text(64).min(1) })
