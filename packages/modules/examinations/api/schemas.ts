import * as z from 'zod'
import { ticked } from '@campusos/module-framework'
import { examKindEnum, schemeKindEnum } from '../schema'

const uuid = z.uuid()
const name = z.string().min(1).max(200).trim()

/** Two decimals, because that is what the numeric columns hold. */
const marks = z.coerce.number().min(0).max(10_000).multipleOf(0.01)
/** A blank or whitespace-only cell is no mark; z.coerce.number would make it a false zero. */
const cell = <T extends z.ZodType>(t: T) => z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), t)

export const createExamSchema = z
  .object({
    offeringId: uuid,
    name,
    kind: z.enum(examKindEnum.enumValues),
    maxMarks: marks.refine((n) => n > 0, 'must be greater than zero'),
    weightPercent: z.coerce.number().min(0.01).max(100),
    /** An ISO instant, or a wall-clock time as a form sends it, read in `timeZone`. */
    scheduledAt: z.preprocess(
      (v) => (v === '' ? null : v),
      z
        .string()
        .trim()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/, 'a date and time')
        .nullish(),
    ),
    timeZone: z.string().trim().min(1).max(64).default('Asia/Kolkata'),
    roomId: z.preprocess((v) => (v === '' ? null : v), uuid.nullish()),
  })
  .meta({ id: 'ExamCreate' })

/**
 * One student's mark. `absent` and a null score are different states and the
 * schema keeps them so: absent means sat out a weighted component, null means
 * marked later.
 */
export const markEntrySchema = z
  .object({
    studentId: z.string().min(1),
    obtained: cell(marks.nullish()),
    absent: z.preprocess(ticked, z.boolean()).default(false),
    // What the grid showed when it was loaded (hidden columns). Present only
    // from the browser form; a JSON caller that omits them overwrites as before.
    wasObtained: cell(marks.nullish()),
    wasAbsent: z.preprocess(ticked, z.boolean()).optional(),
  })
  .refine((m) => !(m.absent && m.obtained !== null && m.obtained !== undefined), {
    message: 'an absent student cannot also have a score',
    path: ['obtained'],
  })
  .meta({ id: 'ExamMarkEntry' })

export const enterMarksSchema = z
  .object({ examId: uuid, marks: z.array(markEntrySchema).min(1).max(1000) })
  .meta({ id: 'ExamEnterMarks' })

export const publishExamSchema = z
  .object({ examId: uuid })
  .meta({ id: 'ExamPublish' })

/**
 * The only way to change a published mark. The reason is mandatory here, in the
 * audit row, and in the database trigger -- three places, because this is the
 * one path an institution will be asked to justify in a dispute.
 */
const reviewReason = z.string().trim().min(10).max(500)

/**
 * A proposal, not a change: one person names the new value, a different
 * administrator decides it (P1-07c). `expectedRevision` is the revision of the
 * mark the proposer was looking at; a stale proposal is refused.
 */
export const reviseMarkSchema = z
  .strictObject({
    examId: uuid,
    studentId: z.string().min(1),
    obtained: marks.nullish(),
    absent: z.boolean().default(false),
    expectedRevision: z.coerce.number().int().min(0).max(32766),
    /** The student's open request this proposal answers, if any. */
    requestId: uuid.optional(),
    reason: reviewReason,
  })
  .refine((m) => (m.absent ? m.obtained == null : m.obtained != null), {
    message: 'propose a score, or mark the student absent without one',
    path: ['obtained'],
  })
  .meta({ id: 'ExamReviseMark' })

/** A student asks for their own visible mark to be looked at again. */
export const requestMarkReviewSchema = z
  .strictObject({
    markId: uuid,
    kind: z.enum(['recheck', 're_evaluation']),
    reason: reviewReason,
  })
  .meta({ id: 'ExamRequestMarkReview' })

export const decideMarkReviewSchema = z
  .strictObject({
    requestId: uuid,
    decision: z.enum(['approve', 'reject']),
    reason: reviewReason,
  })
  .meta({ id: 'ExamDecideMarkReview' })

export const listMarkReviewsSchema = z
  .strictObject({ examId: uuid.optional(), after: uuid.optional() })
  .meta({ id: 'ExamListMarkReviews' })

const reviewStatus = z.enum(['requested', 'proposed', 'approved', 'rejected'])

/** What every review mutation answers with. */
export const markReviewResultSchema = z
  .object({ requestId: uuid, status: reviewStatus, notice: z.string() })
  .meta({ id: 'ExamMarkReviewResult' })

export const markReviewPageSchema = z
  .object({
    rows: z.array(
      z.object({
        requestId: uuid,
        markId: uuid,
        examId: uuid,
        kind: z.enum(['correction', 'recheck', 're_evaluation']),
        status: reviewStatus,
        createdAt: z.string(),
        decidedAt: z.string().nullable(),
        /** Staff only; a student's page never carries it. */
        staff: z
          .object({
            studentId: z.string(),
            makerId: z.string().nullable(),
            baseRevision: z.number().int(),
            proposedScore: z.number().nullable(),
            proposedAbsent: z.boolean().nullable(),
          })
          .optional(),
      }),
    ),
    next: uuid.nullable(),
  })
  .meta({ id: 'ExamMarkReviewPage' })

export const unpublishExamSchema = z
  .object({
    examId: uuid,
    reason: z.string().trim().min(10).max(500),
  })
  .meta({ id: 'ExamUnpublish' })

// --- grading schemes -------------------------------------------------------

export const bandSchema = z
  .object({
    minPercent: z.coerce.number().min(0).max(100),
    label: z.string().min(1).max(8).trim(),
    points: z.coerce.number().min(0).max(100).nullish(),
    isPass: z.boolean().default(true),
  })
  .meta({ id: 'ExamGradeBand' })

export const createSchemeSchema = z
  .object({
    name,
    // A school scheme is made by the report card operations, never by hand (D808).
    kind: z.enum(['percentage', 'gpa', 'custom']),
    maxPoints: z.coerce.number().min(1).max(100).nullish(),
    isDefault: z.boolean().default(false),
    bands: z.array(bandSchema).max(30).default([]),
  })
  .refine((s) => s.kind === 'percentage' || s.bands.length > 0, {
    message: 'a gpa or custom scheme needs at least one band',
    path: ['bands'],
  })
  .refine(
    (s) => new Set(s.bands.map((b) => b.minPercent)).size === s.bands.length,
    { message: 'two bands cannot share a floor', path: ['bands'] },
  )
  .meta({ id: 'ExamCreateScheme' })

export const setProgramSchemeSchema = z
  .object({ programId: z.uuid(), schemeId: z.uuid() })
  .meta({ id: 'ExamSetProgramScheme' })

export const finaliseCourseSchema = z
  .object({
    offeringId: z.uuid(),
    /**
     * Required in spirit rather than by the schema on a first finalise, because
     * "results finalised" is the reason. A correction supplies its own, and the
     * trigger on the record refuses the change without one.
     */
    reason: z.string().min(5).max(500).trim().optional(),
  })
  .meta({ id: 'ExamFinaliseCourse' })

// --- reads -----------------------------------------------------------------

export const gradeSchema = z
  .object({
    courseCode: z.string(),
    courseTitle: z.string(),
    credits: z.number(),
    percent: z.number(),
    complete: z.boolean(),
    label: z.string().nullable(),
    points: z.number().nullable(),
    passed: z.boolean(),
  })
  .meta({ id: 'ExamGrade' })

export const transcriptSchema = z
  .object({
    studentName: z.string().nullable(),
    studentEmail: z.string().nullable(),
    institutionName: z.string(),
    programCode: z.string().nullable(),
    schemeName: z.string(),
    schemeKind: z.enum(schemeKindEnum.enumValues),
    terms: z.array(
      z.object({
        termCode: z.string(),
        termName: z.string(),
        grades: z.array(gradeSchema),
        gpa: z.number().nullable(),
        credits: z.number(),
      }),
    ),
    cumulativeGpa: z.number().nullable(),
    totalCredits: z.number(),
    /** True when any course still has unmarked weight. Printed on the PDF. */
    provisional: z.boolean(),
  })
  .meta({ id: 'ExamTranscript' })

export type Transcript = z.infer<typeof transcriptSchema>
export type Grade = z.infer<typeof gradeSchema>

// --- outcome-based education (P3-02b, decisions 2176 to 2179) -------------------

const statement = z.string().trim().min(5).max(500)

export const saveCourseOutcomeSchema = z
  .object({ id: uuid.optional(), courseId: uuid, code: z.string().regex(/^CO[1-9][0-9]?$/), statement })
  .meta({ id: 'ExamSaveCourseOutcome' })
export const saveProgrammeOutcomeSchema = z
  .object({ id: uuid.optional(), programId: uuid, code: z.string().regex(/^(PO|PSO)[1-9][0-9]?$/), statement })
  .meta({ id: 'ExamSaveProgrammeOutcome' })
export const deleteOutcomeSchema = z.object({ id: uuid }).meta({ id: 'ExamDeleteOutcome' })
export const setCoPoSchema = z
  .object({
    coId: uuid,
    poId: uuid,
    // A form posts text, and an empty field not at all: `none` is how it removes a link (NEW-1603).
    strength: z.preprocess((v) => (v === 'none' ? null : typeof v === 'string' ? Number(v) : v), z.union([z.literal(1), z.literal(2), z.literal(3), z.null()])),
  })
  .meta({ id: 'ExamSetCoPo' })
export const mapExamSchema = z
  // A missing list is refused, not read as empty (V-3). A form cannot post an empty list, so its `none` box stands for one.
  .object({ examId: uuid, coIds: z.preprocess((v) => (Array.isArray(v) && v.length === 1 && v[0] === 'none' ? [] : v), z.array(z.uuid({ error: (i) => (i.input === 'none' ? 'Tick either outcomes or None of them' : undefined) })).max(99)) })
  .meta({ id: 'ExamMapExam' })
export const offeringIdSchema = uuid
export const programmeYearSchema = z.object({ programId: uuid, academicYear: z.number().int().min(2000).max(2100) })

export const saveObeSettingsSchema = z
  .object({
    targetPercent: z.coerce.number().gt(0).max(100),
    level1: z.coerce.number().gt(0).max(100),
    level2: z.coerce.number().gt(0).max(100),
    level3: z.coerce.number().gt(0).max(100),
  })
  .refine((s) => s.level1 < s.level2 && s.level2 < s.level3, { message: 'levels must rise: level 1 < level 2 < level 3' })
  .meta({ id: 'ExamSaveObeSettings' })
