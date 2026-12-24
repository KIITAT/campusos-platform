import * as z from 'zod'
import { ticked } from '@campusos/module-framework'
import { RELIGIONS, QUALIFICATIONS, SOCIAL_CATEGORIES, APPOINTMENTS, ACCOUNT_HEADS } from '../schema'

/** The module owns its contract; api-contracts builds the OpenAPI document from these. */

const uuid = z.uuid()
const blank = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v)
/** Absent leaves the field alone; blank or null clears it. */
const opt = <T extends z.ZodType>(s: T) => z.preprocess(blank, s.nullable().optional())
/** A yes/no select on a form, or a real boolean from JSON. Blank leaves the field alone. */
const yn = z.preprocess((v) => (v === 'yes' || v === 'true' || v === 'on' ? true : v === 'no' || v === 'false' || v === 'off' ? false : v === '' ? undefined : v), z.boolean().optional())
const ynNullable = z.preprocess((v) => (v === 'yes' || v === 'true' ? true : v === 'no' || v === 'false' ? false : v === '' ? null : v), z.boolean().nullable().optional())
const upper2 = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'two letters')

export const settingsSchema = z
  .object({
    aisheCode: opt(z.string().trim().regex(/^[UCS]-[0-9]{1,6}$/, 'like U-0123')),
    udiseCode: opt(z.string().trim().regex(/^[0-9]{11}$/, 'eleven digits')),
    nirfId: opt(z.string().trim().min(3).max(40)),
    nadOrgCode: opt(z.string().trim().min(1).max(40)),
    orgName: opt(z.string().trim().min(1).max(200)),
    stateCode: opt(upper2),
  })
  .meta({ id: 'RegulatorSettings' })

export const studentFactsSchema = z
  .object({
    studentId: z.string().min(1),
    gender: opt(z.enum(['M', 'F', 'T'])),
    nameAsAadhaar: opt(z.string().trim().min(1).max(100)),
    religion: opt(z.enum(RELIGIONS)),
    pwbd: yn,
    disabilityCode: opt(z.coerce.number().int().min(1).max(21)),
    disabilityCertificate: ynNullable,
    disabilityPercent: opt(z.coerce.number().int().min(0).max(100)),
    nationality: opt(upper2),
    domicileState: opt(upper2),
    motherTongue: opt(z.string().trim().min(1).max(40)),
    pen: opt(z.string().trim().regex(/^[0-9]{6,20}$/, 'digits, 6 to 20')),
    rteAdmitted: yn,
    bpl: yn,
  })
  .meta({ id: 'RegulatorStudentFacts' })

export const staffFactsSchema = z
  .object({
    staffId: uuid,
    gender: opt(z.enum(['M', 'F', 'T'])),
    socialCategory: opt(z.enum(SOCIAL_CATEGORIES)),
    religion: opt(z.enum(RELIGIONS)),
    pwbd: yn,
    highestQualification: opt(z.enum(QUALIFICATIONS)),
    isTeaching: yn,
    appointment: opt(z.enum(APPOINTMENTS)),
  })
  .meta({ id: 'RegulatorStaffFacts' })

export const programFactsSchema = z
  .object({
    programId: uuid,
    aisheLevel: opt(z.enum(['phd', 'mphil', 'pg', 'pg_diploma', 'ug', 'diploma', 'certificate', 'integrated'])),
    discipline: opt(z.coerce.number().int().min(1).max(23)),
    nirfType: opt(z.enum(['UG3', 'UG4', 'PG1', 'PG2', 'PG3', 'PGINT'])),
    udiseGrade: opt(z.enum(['PP3', 'PP2', 'PP1', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'])),
    udiseStream: opt(z.coerce.number().int().min(1).max(5)),
    mode: z.preprocess(blank, z.enum(['regular', 'distance', 'online']).optional()),
  })
  .meta({ id: 'RegulatorProgramFacts' })

export const intakeSchema = z
  .object({
    programId: uuid,
    academicYear: z.coerce.number().int().min(2000).max(2100),
    sanctioned: z.coerce.number().int().min(0).max(100000),
  })
  .meta({ id: 'RegulatorIntake' })

export const postsSchema = z
  .object({
    academicYear: z.coerce.number().int().min(2000).max(2100),
    sanctionedTeaching: z.coerce.number().int().min(0).max(100000),
  })
  .meta({ id: 'RegulatorPosts' })

export const progressionSchema = z
  .object({
    studentId: z.string().min(1),
    academicYear: z.coerce.number().int().min(2000).max(2100),
    kind: z.enum(['higher_studies', 'qualifying_exam']),
    detail: z.string().trim().min(1).max(200),
  })
  .meta({ id: 'RegulatorProgression' })

export const deleteProgressionSchema = z.object({ id: uuid }).meta({ id: 'RegulatorDeleteProgression' })

export const accountHeadSchema = z
  .object({ accountId: uuid, head: z.preprocess(blank, z.enum(ACCOUNT_HEADS).nullable()) })
  .meta({ id: 'RegulatorAccountHead' })

export type StudentFactsInput = z.infer<typeof studentFactsSchema>
export type StaffFactsInput = z.infer<typeof staffFactsSchema>

export const buildBatchSchema = z
  .object({
    kind: z.enum(['marksheet', 'certificate']),
    /** A marksheet batch is for one term. */
    termId: z.preprocess(blank, uuid.optional()),
    /** A trial is built from the same rules, named TRIAL-, and can only be discarded (decision 2170). */
    trial: z.preprocess(ticked, z.boolean()).default(false),
  })
  .meta({ id: 'RegulatorBuildBatch' })

export const batchRefSchema = z.object({ batchId: uuid }).meta({ id: 'RegulatorBatchRef' })

export const closeBatchSchema = z
  .object({ batchId: uuid, reason: z.string().trim().min(10).max(300) })
  .meta({ id: 'RegulatorCloseBatch' })
