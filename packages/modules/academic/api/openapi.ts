import * as z from 'zod'
import { manifest } from '../manifest'
import {
  addEquivalenceSchema,
  addPrerequisiteSchema,
  addSectionMemberSchema,
  setClassTeacherSchema,
  setDepartmentHeadSchema,
  createCourseSchema,
  createDepartmentSchema,
  createOfferingSchema,
  createProgramSchema,
  setProgramExitSchema,
  exitWithAwardSchema,
  reenterProgrammeSchema,
  createRoomSchema,
  createSectionSchema,
  correctCompletionSchema,
  createCurriculumSchema,
  createRequirementSchema,
  createSlotSchema,
  createTermSchema,
  declareProgramSchema,
  degreeAuditQuerySchema,
  gpaPolicySchema,
  degreeAuditSchema,
  eligibilityResultSchema,
  eligibilitySchema,
  endStudentProgramSchema,
  recordCompletionSchema,
  setCurrentTermSchema,
  setTermCalendarSchema,
  timetableSchema,
  waivePrerequisiteSchema,
} from './schemas'
import { studentProfileSchema } from './profiles'
import { recordConsentSchema } from './consents'
import { promoteSectionSchema, setNextSchoolProgramSchema } from './promotion'
import { changeClassSchema, withdrawChangeSchema } from './changes'

/**
 * The module contributes its own paths to the single OpenAPI document.
 * api-contracts merges these -- one import line per module, mirroring the
 * registry, rather than a growing hand-written spec.
 */
const base = manifest.apiBasePath

const errorRef = z.object({ error: z.string(), message: z.string() })

const post = (summary: string, schema: z.ZodType) => ({
  post: {
    summary,
    tags: ['academic'],
    requestBody: { content: { 'application/json': { schema } } },
    responses: {
      '200': { description: 'Created' },
      '204': { description: 'Applied' },
      '403': {
        description: 'Forbidden, or the module is not enabled',
        content: { 'application/json': { schema: errorRef } },
      },
      '409': {
        description: 'Conflicts with an existing row or a constraint',
        content: { 'application/json': { schema: errorRef } },
      },
    },
  },
})

const list = (summary: string) => ({
  get: {
    summary,
    tags: ['academic'],
    responses: {
      '200': { description: 'OK' },
      '403': {
        description: 'Forbidden, or the module is not enabled',
        content: { 'application/json': { schema: errorRef } },
      },
    },
  },
})

const lookup = (summary: string) => ({
  get: {
    summary,
    tags: ['academic'],
    parameters: [{ name: 'q', in: 'query', required: true, description: 'One to 100 characters', schema: { type: 'string', minLength: 1, maxLength: 100 } }],
    responses: {
      '200': { description: 'At most 12 hits: id, title, detail and href (null for a picker)' },
      '400': { description: 'invalid_search', content: { 'application/json': { schema: errorRef } } },
      '403': { description: 'Forbidden, or the module is not enabled', content: { 'application/json': { schema: errorRef } } },
      '429': { description: 'Too many lookups (120 a minute); see Retry-After', content: { 'application/json': { schema: errorRef } } },
    },
  },
})

export const paths = {
  [`${base}/record-search`]: lookup('Find a student by roll number, registration number or name (the office)'),
  [`${base}/classes/change`]: post('Cancel, move or hand to a substitute one meeting of a class', changeClassSchema),
  [`${base}/classes/change/withdraw`]: post('Withdraw a change: the class meets as usual', withdrawChangeSchema),
  [`${base}/week`]: list('The week containing a date (date=YYYY-MM-DD), with changes applied, for the caller'),
  [`${base}/profile`]: {
    ...list("A student's roll and registration numbers, phone and address: their own, or any for staff (studentId)"),
    ...post("Set a student's roll and registration numbers, phone and address (the office)", studentProfileSchema),
  },
  [`${base}/consents`]: {
    ...list("A student's recorded choices (studentId): the privacy notice, counselling self-checks and the APAAR ID"),
    ...post("Record a choice for a student: a guardian for a minor, the student once adult, or the office from a form", recordConsentSchema),
  },
  [`${base}/years`]: {
    get: {
      summary: "The institution's terms, newest first, as { id, code, label, current }: what the desktop client's year selector shows",
      tags: ['academic'],
      responses: {
        '200': { description: 'OK' },
        '403': { description: 'Module not enabled for this institution', content: { 'application/json': { schema: errorRef } } },
      },
    },
  },
  [`${base}/term-codes`]: {
    get: {
      summary: 'Each term as { code, label, current }: the vocabulary the on-premises assistant host reads to turn a season into a term code',
      tags: ['academic'],
      responses: {
        '200': { description: 'OK' },
        '403': { description: 'Module not enabled for this institution', content: { 'application/json': { schema: errorRef } } },
      },
    },
  },
  [`${base}/timetable`]: {
    get: {
      summary:
        'The weekly timetable for the current term, scoped to the caller: their cohorts if a student, what they teach if a lecturer, the whole institution for an admin',
      tags: ['academic'],
      responses: {
        '200': {
          description: 'OK. An empty timetable when no term is current.',
          content: { 'application/json': { schema: timetableSchema } },
        },
        '403': {
          description: 'Module not enabled for this institution',
          content: { 'application/json': { schema: errorRef } },
        },
      },
    },
  },
  [`${base}/departments`]: post('Create a department', createDepartmentSchema),
  [`${base}/programs`]: post('Create a programme', createProgramSchema),
  [`${base}/courses`]: post('Create a course', createCourseSchema),
  [`${base}/rooms`]: post('Create a room', createRoomSchema),
  [`${base}/terms`]: post('Create an academic term', createTermSchema),
  [`${base}/terms/current`]: post('Mark a term as current', setCurrentTermSchema),
  [`${base}/sections`]: post('Create a cohort', createSectionSchema),
  [`${base}/sections/members`]: post('Add a student to a cohort', addSectionMemberSchema),
  [`${base}/sections/class-teacher`]: post("Set or clear a cohort's class teacher, by email", setClassTeacherSchema),
  [`${base}/programs/exit`]: post('Declare a programme as an exit award of another (certificate after year one, diploma after year two), or clear it', setProgramExitSchema),
  [`${base}/exits`]: post('Leave a programme with an exit award its curriculum has been met for (certificate or diploma)', exitWithAwardSchema),
  [`${base}/reentries`]: post('Come back to the parent programme after an exit, within seven years of first reading it', reenterProgrammeSchema),
  [`${base}/exit-options`]: list('The exit awards a declaration could be left for, and what each still needs'),
  [`${base}/programs/next`]: post("Set or clear a school class's next class, for the year-end promotion", setNextSchoolProgramSchema),
  [`${base}/sections/promote`]: post('Promote and detain a school section at the end of the session, once', promoteSectionSchema),
  [`${base}/departments/head`]: post("Set or clear a department's head (a HoD), by email", setDepartmentHeadSchema),
  [`${base}/offerings`]: post('Offer a course to a cohort in a term', createOfferingSchema),
  [`${base}/slots`]: post('Add a weekly timetable slot', createSlotSchema),

  [`${base}/terms/calendar`]: post(
    "Set a term's registration and drop dates",
    setTermCalendarSchema,
  ),
  [`${base}/curricula`]: {
    ...post('Create a curriculum for a catalogue year', createCurriculumSchema),
    ...list('Every curriculum, with its requirements'),
  },
  [`${base}/gpa-policy`]: {
    ...post('Set a grade point average rule from a date', gpaPolicySchema),
    ...list('The grade point average rules, oldest first'),
  },
  [`${base}/requirements`]: post(
    'Add a degree requirement and the courses that satisfy it',
    createRequirementSchema,
  ),
  [`${base}/prerequisites`]: {
    ...post('Require one course before another', addPrerequisiteSchema),
    ...list('Every prerequisite edge'),
  },
  [`${base}/prerequisites/waivers`]: {
    ...post('Excuse a named student from a prerequisite', waivePrerequisiteSchema),
    ...list('Waivers on file, newest first'),
  },
  [`${base}/equivalences`]: post(
    'Record two courses as the same course, cross-listed or accepted in transfer',
    addEquivalenceSchema,
  ),
  [`${base}/students/programs`]: {
    ...post('Declare a programme for a student', declareProgramSchema),
    ...list("A student's declared programmes; the caller's own without a studentId"),
  },
  [`${base}/students/programs/end`]: post(
    'Complete, withdraw from or transfer out of a programme',
    endStudentProgramSchema,
  ),
  [`${base}/completions`]: {
    ...post('Record a passed course, earned here or accepted in transfer', recordCompletionSchema),
    ...list("A student's completed courses"),
  },
  [`${base}/completions/correct`]: post(
    'Correct a completed course, with a reason that goes on the record',
    correctCompletionSchema,
  ),
  [`${base}/degree-audit`]: {
    post: {
      summary: "What a student's degree still needs, and what the average is",
      tags: ['academic'],
      requestBody: { content: { 'application/json': { schema: degreeAuditQuerySchema } } },
      responses: {
        '200': {
          description: 'OK',
          content: { 'application/json': { schema: degreeAuditSchema } },
        },
        '403': {
          description: 'Forbidden, or the module is not enabled',
          content: { 'application/json': { schema: errorRef } },
        },
        '404': {
          description: 'No such student, or no programme declared',
          content: { 'application/json': { schema: errorRef } },
        },
      },
    },
  },
  [`${base}/eligibility`]: {
    post: {
      summary: 'Whether a student may take a course, and what is missing if not',
      tags: ['academic'],
      requestBody: { content: { 'application/json': { schema: eligibilitySchema } } },
      responses: {
        '200': {
          description: 'OK',
          content: { 'application/json': { schema: eligibilityResultSchema } },
        },
        '403': {
          description: 'Forbidden, or the module is not enabled',
          content: { 'application/json': { schema: errorRef } },
        },
        '404': {
          description: 'No such course',
          content: { 'application/json': { schema: errorRef } },
        },
      },
    },
  },
}
