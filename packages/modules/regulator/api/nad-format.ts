/**
 * The NAD file layouts, fixed in one place (decision 2167). Each constant is an order-preserving subsequence of the
 * official sample's header row (committed as a fixture, tested), so a later template version is a new constant set
 * here and nothing else. Marksheet: Guidelines v2.12 and sample v7.2; certificate: Guidelines v2.4 and sample v3.1.
 */

export const MARKSHEET_HEADERS_FIXED = [
  'ORG_CODE', 'ORG_NAME', 'ACADEMIC_COURSE_ID', 'COURSE_NAME', 'ADMISSION_YEAR', 'STREAM', 'SESSION', 'REGN_NO', 'RROLL',
  'ABC_ACCOUNT_ID', 'CNAME', 'AADHAAR_NAME', 'GENDER', 'DOB', 'CASTE', 'MRKS_REC_STATUS', 'RESULT', 'YEAR', 'MONTH', 'SEM',
  'TERM_TYPE', 'TOT_CREDIT', 'TOT_CREDIT_POINTS', 'CGPA', 'CGPA_SCALE', 'SGPA',
] as const

/** The subject columns the sample carries, in its order, after `SUBn`. */
export const MARKSHEET_SUBJECT_FIELDS = ['NM', '', '_STATUS', '_GRADE', '_GRADE_POINTS', '_CREDIT', '_CREDIT_POINTS'] as const

/** Mandatory in the guideline's "With ABC ID" column and absent from the sample: they follow each subject's sample columns. */
export const MARKSHEET_SUBJECT_GUIDELINE_ONLY = ['_GRADE_LETTER', '_GRADE_SH', '_CREDIT_MAX', '_CREDIT_EARNED', '_CREDIT_POINTS_MAX'] as const

export const CERTIFICATE_HEADERS = [
  'ORG_CODE', 'ORG_NAME', 'ACADEMIC_COURSE_ID', 'COURSE_NAME', 'SESSION', 'REGN_NO', 'RROLL', 'ABC_ACCOUNT_ID', 'CNAME', 'GENDER',
  'DOB', 'CASTE', 'MRKS_REC_STATUS', 'RESULT', 'YEAR', 'MONTH', 'DOI', 'CERT_NO', 'CGPA', 'GRADUATION_LEVEL',
] as const

/** More completions than this in one term cannot be one file row (decision 2169). */
export const MAX_SUBJECTS = 40

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const

/** `YYYY-MM-DD` to `DD/MM/YYYY`. */
export const ddmmyyyy = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`

const ROMAN: [number, string][] = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]
/** 1 to 20 as a Roman numeral; anything else as the plain number. */
export function roman(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 20) return String(n)
  let out = ''
  let left = n
  for (const [v, s] of ROMAN) while (left >= v) { out += s; left -= v }
  return out
}

/** The fixed columns, then each subject's columns in turn: sample fields, then the guideline-only ones. */
export function marksheetHeader(subjects: number): string[] {
  const head: string[] = [...MARKSHEET_HEADERS_FIXED]
  for (let k = 1; k <= subjects; k++) {
    for (const f of [...MARKSHEET_SUBJECT_FIELDS, ...MARKSHEET_SUBJECT_GUIDELINE_ONLY]) head.push(`SUB${k}${f}`)
  }
  return head
}

/** Two decimals, or blank. */
export const dec2 = (v: number | string | null | undefined): string => (v === null || v === undefined || v === '' ? '' : Number(v).toFixed(2))

/** Caste code (decision 2168): EWS is General for this file. */
export const casteCode = (category: string | null): string =>
  category === 'general' || category === 'ews' ? 'GEN' : category === 'obc' ? 'OBC' : category === 'sc' ? 'SC' : category === 'st' ? 'ST' : ''

/** The guideline allows `X` for a gender that was not recorded (NEW-1204). */
export const genderCode = (g: string | null): string => (g === 'M' || g === 'F' || g === 'T' ? g : 'X')

export const graduationLevel = (level: string): string => (level === 'postgraduate' || level === 'doctoral' ? 'PG' : 'UG')
