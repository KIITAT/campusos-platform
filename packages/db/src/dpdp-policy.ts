/**
 * What a DPDP export may hand over, table by table.
 *
 * The export still *finds* tables from the catalogue -- every foreign key to
 * `users` -- so nothing about a person is missed by accident. What it no
 * longer does is hand over whatever it finds. `select *` on every such table
 * returned Auth.js session tokens, Google refresh tokens and the secrets that
 * sign a teacher's attendance QR codes (SEC-01, NEW-01), to whoever asked for
 * the export. A table is exported only once somebody has decided it should be.
 *
 * Three layers, so one mistake is not a leak:
 *
 *  1. a table that is not listed here is not exported at all. A plugin that
 *     ships a table before core classifies it fails safe, and CI fails it by
 *     name (dpdp-policy.test.ts) so it does not stay unclassified;
 *  2. credentials are excluded by name, and columns that carry one are omitted
 *     or the table is reduced to the columns that are about the person;
 *  3. any remaining column whose name looks like a secret is redacted, unless
 *     it is listed in SAFE_COLUMNS after review. CI fails on a new one, so the
 *     review happens rather than the redaction silently standing in for it.
 *
 * Erasure rules and rows about a person keyed by someone else live in each
 * module's own migration (schema dpdp_subject, decision 220). This
 * classification of what an export hands over is still core's:
 * ponytail: one list for every module, move it into the modules if a third
 * party ever ships one.
 */

export type ExportRule =
  /** Every column, after secret-looking ones are redacted. */
  | 'export'
  /** Never exported: a credential, or a table that is not about the person. */
  | 'exclude'
  /** Every column except these. */
  | { omit: readonly string[] }
  /**
   * Only these columns. `through: 'auth'` reads the table with the auth role,
   * for the tables the application role may no longer read at all (SEC-05).
   */
  | { only: readonly string[]; through?: 'auth' }

/** Column names that might hold a credential. Broad on purpose. */
export const SECRET_LIKE = /(token|secret|password|passwd|hash|salt|nonce|private|credential|otp|key|signature|cookie)/i

/** Columns that match SECRET_LIKE but were reviewed and carry no secret. */
export const SAFE_COLUMNS: readonly string[] = [
  // A digest of the scan the student made, and its one-time number: evidence
  // of their own attendance, useless for signing anything.
  'attendance_records.payload_hash',
  'attendance_records.scan_nonce',
  // A duration, not a token.
  'attendance_sessions.token_window_seconds',
  // The public half of the student's device key. The private half never
  // leaves the phone.
  'attendance_devices.public_key',
  // The key of a preset remark in the class's report template ("steady"), not a credential.
  'exam_report_card_entries.remark_key',
  // Student and term ids and roll numbers a NAD status file names; no secret (P3-01d, NEW-1209).
  'regulator_nad_batch_rows.subject_key',
  'regulator_nad_batch_rows.match_key',
  'regulator_nad_records.subject_key',
]

/**
 * Tables the web host creates rather than a migration in this repository, so
 * the catalogue check here cannot see them. Classified all the same.
 */
export const HOST_TABLES: readonly string[] = ['installed_plugins']

export const EXPORT_POLICY: Readonly<Record<string, ExportRule>> = {
  // core: credentials and the job queue
  accounts: 'exclude',
  sessions: 'exclude',
  // The encrypted TOTP secret and the recovery state of the second factor (P1-15c.1): a credential, never handed over.
  auth_mfa: 'exclude',
  // No foreign key (it is keyed by address), so discovery never reaches it;
  // listed so that a later one cannot quietly export it.
  verificationToken: 'exclude',
  // Which phones the person paired and when -- never the token or code hash.
  device_tokens: { only: ['id', 'device_name', 'created_at', 'last_used_at', 'revoked_at'], through: 'auth' },
  invitations: { omit: ['token_hash'] },
  // Leases and payloads of internal work, not a record about the person.
  background_jobs: 'exclude',
  // The salt is the chain's, not the person's (P0-02).
  audit_log: { omit: ['salt'] },
  // Who opened this person's records (P1-08c); the chain columns are not theirs.
  sensitive_reads: { omit: ['salt', 'prev_hash', 'hash'] },
  privacy_officers: 'export',
  // The institution's record of an incident, not about the person who recorded it (P1-08d).
  breach_incidents: 'exclude',
  installed_plugins: { only: ['module_id', 'version', 'installed_at'] },
  // The assistant's trail (P2-25a1): what was asked of which tool and how it ended, never a commitment or a key version.
  assistant_events: { only: ['turn_id', 'ordinal', 'occurred_at', 'kind', 'status', 'tool', 'source', 'row_count'] },
  // The person's saved dashboard: block refs and sizes (P2-26).
  dashboard_layouts: 'export',
  offline_settings: 'exclude',
  offline_devices: { omit: ['data_key'] },
  offline_held: { omit: ['body', 'message', 'summary'] },
  institution_profile: 'exclude',
  // A person's saved chart recipes: presentation choices and declared filters, never result rows (P2-27).
  charts_definitions: 'export',
  // The subject's own recorded choices (P1-08b).
  guardian_consents: 'export',

  // workflow (core 0023, P2-01): who authorised what. No payload, title or note.
  workflow_requests: { only: ['id', 'doc_type', 'doc_id', 'status', 'step', 'creator_id', 'created_at', 'closed_at'] },
  workflow_decisions: { only: ['id', 'request_id', 'step', 'decision', 'decided_by', 'on_behalf_of', 'created_at'] },
  workflow_delegations: { omit: ['reason'] },
  workflow_rules: { only: ['id', 'doc_type', 'created_by', 'created_at'] },
  // The assistant's proposals (P2-31): which agent a person switched on or started. No proposal names a person.
  ai_settings: { only: ['agent', 'enabled', 'updated_at'] },
  ai_runs: { only: ['id', 'agent', 'trigger_kind', 'status', 'created_at', 'finished_at'] },

  // academic
  academic_class_changes: 'export',
  academic_course_completions: 'export',
  academic_departments: 'export',
  academic_gpa_policies: 'export',
  academic_offerings: 'export',
  academic_prerequisite_waivers: 'export',
  academic_section_members: 'export',
  academic_sections: 'export',
  academic_student_profiles: { omit: ['roll_key', 'registration_key'] },
  academic_student_programs: 'export',

  admissions_applications: 'export',
  admissions_enquiries: 'export',
  alumni_profiles: 'export',
  alumni_registrations: 'export',

  // attendance. The QR signing secrets are the teacher's credential for the
  // class: anybody holding one can mint scans for it (NEW-01).
  attendance_daily_marks: 'export',
  attendance_idempotency_keys: 'exclude',
  attendance_daily_submissions: { omit: ['result'] },
  attendance_devices: { omit: ['device_hash'] },
  attendance_excuses: 'export',
  attendance_offline_credentials: 'exclude',
  attendance_records: 'export',
  attendance_sessions: { omit: ['token_secret'] },

  // care (counselling). Notes about a student's case are in that student's
  // export (decision 221); counsel confirms (P1-08).
  care_appointments: 'export',
  care_counsellors: 'export',
  care_instruments: 'export',
  care_notes: 'export',
  care_requests: 'export',
  care_results: 'export',
  care_shared_results: 'export',
  care_settings: 'export',

  // ceremony
  ceremony_candidates: 'export',
  ceremony_certificates: 'export',
  ceremony_events: 'export',
  ceremony_holds: 'export',
  // School transfer certificates (P1-13d): the header is about the pupil; the printable snapshot is erased with them.
  ceremony_transfer_certificates: 'export',
  ceremony_transfer_payloads: 'export',

  // crm (P2-16): a contact is not a user. A staff member's export shows that they owned or
  // worked a lead, never the contact's data (decision 405).
  crm_leads: { only: ['id', 'kind', 'status', 'owner_id', 'created_by', 'created_at'] },
  crm_activities: { only: ['id', 'lead_id', 'kind', 'due_at', 'done_at', 'assignee_id', 'created_by', 'created_at'] },
  crm_notes: { only: ['id', 'lead_id', 'kind', 'author_id', 'created_at'] },
  crm_activity_scripts: 'export',
  crm_teams: 'export',
  crm_team_members: 'export',

  // enrollment
  enrollment_registration_events: 'export',
  enrollment_registrations: 'export',
  // Who last changed an institution-wide credit limit; not about a student (P3-01a).
  enrollment_credit_limits: 'exclude',

  // regulator (P3-01c, decision 2164): a person's own statutory facts are exported; codes, intakes, posts, programme facts and account heads are not about a person
  regulator_settings: 'exclude',
  regulator_student_facts: 'export',
  regulator_staff_facts: 'export',
  regulator_program_facts: 'exclude',
  regulator_intakes: 'exclude',
  regulator_posts: 'exclude',
  regulator_progressions: 'export',
  regulator_account_heads: 'exclude',
  // A batch's file holds other students' data and is the institution's statutory submission, kept indefinitely (decisions 2164, 2191); its rows and records are about the person (NEW-1209).
  regulator_nad_batches: 'exclude',
  regulator_nad_batch_rows: { omit: ['content_sha256'] },
  regulator_nad_records: { omit: ['content_sha256'] },

  // examinations
  exam_backlog_bookings: 'export',
  exam_eligibility_waivers: 'export',
  exam_co_exams: 'exclude',
  exam_co_po: 'exclude',
  exam_course_outcomes: 'exclude',
  exam_enrolments: 'export',
  exam_mark_requests: 'export',
  exam_marks: 'export',
  exam_marks_history: 'export',
  exam_question_papers: 'export',
  exam_obe_settings: 'exclude',
  exam_programme_outcomes: 'exclude',
  exam_report_card_entries: 'export',
  // Issued report cards (P1-13b.3): the pupil's own version metadata and printable payload; erasure empties the payload.
  exam_report_card_versions: 'export',
  exam_windows: 'export',
  exams: 'export',

  // fees
  fee_charge_credit_notes: {
    only: ['id', 'student_id', 'term_id', 'invoice_id', 'charge_id', 'amount_paise', 'posting_date'],
  },
  fee_demand_letters: 'export',
  fee_drop_credits: 'export',
  // Replay guards on payments, refunds and charges (P0-06): ids and a hash,
  // nothing the person said or did that the receipt does not already record.
  fee_idempotency_keys: 'exclude',
  // Operational records of how a credit was attributed and of an audited repair: not exported (P1-03f, decision 1142).
  fee_invoice_student_charges: 'exclude',
  fee_invoices: 'export',
  fee_late_fees: 'export',
  fee_payments: { omit: ['receipt_no_key'] },
  fee_receipt_repairs: 'exclude',
  fee_refunds: 'export',
  fee_scholarship_awards: 'export',
  fee_student_charges: 'export',
  fee_transfer_claims: 'export',
  fee_waivers: 'export',

  // feedback
  feedback_forms: 'export',
  feedback_submissions: 'export',
  feedback_windows: 'export',

  // finance
  finance_approvals: 'export',
  finance_asset_events: 'export',
  finance_assets: 'export',
  finance_bank_statement_lines: 'export',
  finance_bank_statements: 'export',
  finance_exchange_rates: 'export',
  finance_fiscal_years: 'export',
  finance_invoices: 'export',
  finance_journal_entries: 'export',
  finance_journals: 'export',
  finance_material_requests: 'export',
  finance_order_closures: 'export',
  finance_orders: 'export',
  finance_payments: 'export',
  finance_periods: 'export',
  finance_receipts: 'export',
  finance_staff: 'export',
  finance_stock_entries: 'export',

  // documents (P2-19): bytes and titles are disclosed only through the document routes; requests carry digests of codes
  documents_files: { only: ['id', 'kind', 'scope', 'media_type', 'created_at', 'retention_basis', 'retain_until'] },
  documents_sign_requests: 'exclude',
  // The institution's own chart palette; names no person.
  charts_settings: 'exclude',
  documents_signatures: { only: ['id', 'document_id', 'signed_at', 'method', 'intent_version', 'sha256'] },
  // payments (P2-20): connections are configuration with sealed keys; no token, gateway reference or link leaves.
  // A capture names no other person, so an officer who closed one does not receive whose money it was.
  payments_connections: 'exclude',
  payments_attempts: { only: ['id', 'kind', 'amount', 'currency', 'state', 'created_at'] },
  payments_captures: { only: ['id', 'gateway_payment_id', 'amount', 'currency', 'paid_at', 'method', 'created_at'] },
  pos_staff: 'export',
  pos_guests: 'export',
  pos_loyalty_ledger: { only: ['id', 'kind', 'points', 'created_at'] },
  pos_orders: { only: ['id', 'channel', 'status', 'business_date', 'created_at'] },
  pos_bills: { only: ['id', 'number', 'business_date', 'issued_at', 'total_paise'] },
  pos_credit_notes: { only: ['id', 'number', 'business_date', 'total_paise'] },
  pos_sessions: { only: ['id', 'opened_at', 'closed_at', 'status'] },
  pos_cash_movements: { only: ['id', 'kind', 'amount_paise', 'at'] },
  pos_approvals: { only: ['id', 'kind', 'status', 'requested_at', 'decided_at'] },
  pos_tenders: 'exclude',
  pos_refunds: 'exclude',
  pos_kots: 'exclude',
  pos_order_lines: 'exclude',
  pos_checkouts: 'exclude',
  pos_menu_history: 'exclude',
  pos_prints: 'exclude',
  pos_receipt_emails: 'exclude',
  pos_idempotency_keys: 'exclude',
  pos_postings: 'exclude',
  // A recipe is the menu's setup; a guest order holds a guest's name. Free-text reasons stay out.
  pos_recipe_lines: 'exclude',
  pos_table_orders: 'exclude',
  pos_stock_counts: { only: ['id', 'business_date', 'created_at'] },
  pos_offline_leases: { only: ['id', 'status', 'armed_at', 'closed_at'] },
  pos_offline_lost: 'exclude',
  pos_series_skips: 'exclude',
  pos_wastage: { only: ['id', 'qty_milli', 'business_date', 'created_at'] },

  // chat (P2-28a): message text is disclosed only through the chat routes and the safeguarding export
  chat_settings: 'exclude',
  chat_conversations: { only: ['id', 'kind', 'name', 'created_at'] },
  chat_members: { only: ['conversation_id', 'joined_at'] },
  chat_messages: { only: ['id', 'conversation_id', 'body', 'created_at', 'edited_at', 'deleted_at'] },
  chat_message_versions: 'exclude',

  // meetings: a title can name a child, so only the facts of the meeting go out; the link never does
  meetings_settings: 'exclude',
  meetings: { only: ['id', 'title', 'provider', 'starts_at', 'ends_at', 'status'] },
  meetings_invites: { only: ['meeting_id', 'kind', 'added_at'] },
  meetings_opens: { only: ['meeting_id', 'first_at', 'last_at', 'times'] },

  // helpdesk
  helpdesk_cases: 'export',
  helpdesk_messages: 'export',

  // hostel
  hostel_allocations: 'export',
  hostel_blocks: 'export',
  hostel_check_ins: 'export',
  hostel_leaves: 'export',
  hostel_visitors: 'export',
  hostel_warden_scopes: 'export',
  hostel_late_passes: 'export',
  hostel_discipline: 'export',
  hostel_curfew_cases: 'export',
  hostel_presence_log: 'export',
  hostel_policy: 'exclude',
  hostel_event_cursors: 'exclude',
  hostel_late_stay_windows: 'exclude',
  // The mess and room requests (P2-22d, P2-22e): what a resident said or was charged goes in the export; the kitchen's own setup does not.
  hostel_mess_subscriptions: 'export',
  hostel_mess_rebates: 'export',
  hostel_mess_ratings: 'export',
  hostel_room_requests: 'export',
  hostel_condition_checks: 'export',
  hostel_messes: 'exclude',
  hostel_mess_plans: 'exclude',
  hostel_mess_menu: 'exclude',
  hostel_tickets: 'export',
  hostel_ticket_events: 'export',
  hostel_ticket_categories: 'exclude',
  // A photo is the resident's evidence; the file itself stays out of an export, its facts go in.
  hostel_ticket_photos: { only: ['id', 'ticket_id', 'name', 'type', 'size', 'created_at'] },

  // hr
  hr_appraisal_feedback: 'export',
  hr_appraisal_kras: 'export',
  hr_appraisals: 'export',
  hr_comp_off_requests: 'export',
  hr_employee_advances: 'export',
  hr_employment_changes: 'export',
  hr_expense_claim_lines: 'export',
  hr_expense_claims: 'export',
  hr_goals: 'export',
  hr_gratuity_payouts: 'export',
  hr_gratuity_valuations: 'export',
  hr_gratuity_valuation_lines: 'export',
  hr_interview_feedback: 'export',
  hr_job_offers: 'export',
  hr_job_requisitions: 'export',
  hr_leave_allocations: 'export',
  hr_leave_encashments: 'export',
  hr_leave_requests: 'export',
  hr_leave_policy_assignments: 'export',
  hr_onboarding_activities: 'export',
  hr_onboardings: 'export',
  hr_payroll_runs: 'export',
  hr_payroll_arrears: 'export',
  hr_pay_components: 'export',
  hr_payslips: 'export',
  hr_payslip_reissues: 'export',
  hr_remittances: 'export',
  hr_salary_payments: 'export',
  hr_salary_assignments: 'export',
  hr_salary_withholdings: 'export',
  hr_separations: 'export',
  hr_tax_elections: 'export',
  hr_tax_declarations: 'export',
  hr_tax_previous_employment: 'export',
  hr_shift_assignments: 'export',
  hr_shift_requests: 'export',
  hr_staff: 'export',

  library_loans: 'export',
  library_sessions: 'export',
  library_events: 'exclude',

  // mentoring
  mentor_assignments: 'export',
  mentor_leave_applications: 'export',
  mentor_messages: 'export',
  mentor_notes: 'export',

  // notices and notifications
  notice_attachments: 'export',
  notices: 'export',
  notifications: 'export',
  notification_opt_outs: 'export',
  notification_email_opt_outs: 'export',

  // parents
  parent_guardian_invites: 'export',
  parent_links: 'export',

  // placement
  placement_applications: 'export',
  placement_offers: 'export',
  placement_officers: 'export',
  placement_results: 'export',

  // projects (P2-14): work and billing records, kept (decision 221).
  projects_billings: 'export',
  projects_cost_rates: 'export',
  projects_costings: 'export',
  projects_idempotency_keys: 'exclude',
  projects_members: 'export',
  projects_milestones: 'export',
  projects_projects: 'export',
  projects_tasks: 'export',
  projects_timesheets: 'export',
  // reports (P2-05): definitions kept, stored results excluded and purged after 90 days (decision 495).
  reports_reports: 'export',
  reports_runs: 'exclude',

  // learning (P2-39)
  learn_alerts: 'exclude',
  // Staff training (P2-39 g): the person's own record; not who assigned or recorded it.
  learn_enrolments: { only: ['id', 'person_name', 'assigned_on', 'due_on', 'completed_on', 'source', 'note', 'cancelled_at', 'cancel_reason'] },
  // The reason is the teacher's note and may name others.
  learn_extensions: { only: ['post_id', 'due_at', 'created_at'] },
  // Only rows with a student_id belong to a person; a teacher's file is the class's material, like the post (D2720).
  learn_files: { only: ['id', 'name', 'media_type', 'size_bytes', 'created_at', 'removed_at'] },
  learn_idempotency_keys: 'exclude',
  // Material (P2-39 e) names nobody; who made it is in the audit log. A confirmation is the student's own.
  learn_items: 'exclude',
  learn_reads: 'export',
  learn_units: 'exclude',
  learn_posts: { only: ['id', 'kind', 'title', 'for_date', 'created_at'] },
  learn_spaces: 'exclude',
  learn_submissions: 'export',
  learn_ticks: 'export',
  learn_training_groups: 'exclude',
  learn_trainings: 'exclude',

  // quiz
  quiz_attempts: 'export',
  quiz_extensions: 'export',
  quiz_questions: 'export',
  quiz_quizzes: 'export',
  quiz_responses: 'export',

  skill_assessments: 'export',

  // timetable
  timetable_eligibility: 'export',
  timetable_pins: 'export',
  timetable_run_entries: 'export',
  timetable_teachers: 'export',
  timetable_unavailable: 'export',

  transport_assignments: 'export',
}

/** Apply a table's rule and the secret redaction to one exported row. */
export function exportableRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  const rule = EXPORT_POLICY[table]
  const omit = typeof rule === 'object' && 'omit' in rule ? rule.omit : []
  const out: Record<string, unknown> = {}
  for (const [column, value] of Object.entries(row)) {
    if (omit.includes(column)) continue
    out[column] =
      SECRET_LIKE.test(column) && !SAFE_COLUMNS.includes(`${table}.${column}`) ? '[redacted]' : value
  }
  return out
}

/**
 * Why a table's rows stay when their subject is erased (decision 221): four
 * texts, so a receipt can say what was kept and on what footing.
 */
/** Tables erasure only partly clears: their found counts stay on the receipt (NEW-996). */
export const PARTLY_RETAINED: readonly string[] = ['chat_messages', 'learn_enrolments', 'offline_held', 'offline_devices', 'payments_attempts']

export function retentionBasis(table: string): string {
  if (table.startsWith('chat_')) return 'a parent or student conversation, kept for child safeguarding until its retention ends (at least 365 days)'
  if (table === 'sensitive_reads') return 'the record of who opened sensitive records, kept as evidence of access'
  if (table === 'offline_held') return 'a record of offline work the server refused, which may be the only record of money taken: while open it keeps the identifiers, amounts and payment details sent (such as a cheque number, IFSC and account number), with the summary and notes cleared where it names the person; once settled it keeps who settled it, when and the note'
  if (table === 'learn_enrolments') return 'an employment record that proves training, kept with the name'
  if (table === 'offline_devices') return 'a device used for offline work: its code and encryption key are kept so that entries still waiting on it can be handed to the office; its label is erased'
  if (table === 'audit_log') return 'the audit trail, kept under the law that requires it (decision 181)'
  if (table === 'guardian_consents') return 'consent records are evidence the institution must produce (DPDP Act s.6(10))'
  if (table === 'workflow_requests' || table === 'workflow_decisions' || table === 'workflow_delegations' || table === 'workflow_rules') {
    return 'approval records are evidence of who authorised an act'
  }
  if (table.startsWith('fee_') || table.startsWith('finance_') || table.startsWith('payments_')) {
    return 'a financial record, kept for the period tax and accounting law requires'
  }
  if (table.startsWith('hr_')) {
    return 'an employment and payroll record, kept for the period labour and tax law requires'
  }
  if (table.startsWith('pos_')) return 'a sales and cash record, kept for the period tax and accounting law requires'
  // Only the count of a teacher's files reaches a receipt this way; a pupil's own files are deleted (NEW-2538).
  if (table === 'learn_files') return 'files given to a class, which are the material of the class like the post: each is deleted the night after it is removed, or 400 days after it was added'
  if (table.startsWith('documents_')) {
    return 'signed file evidence retained to its documented purpose or legal-obligation deadline'
  }
  if (table.startsWith('reports_')) return 'a report definition the institution keeps; stored results are deleted after 90 days'
  if (table.startsWith('projects_')) {
    return 'a work and billing record, kept for the period tax and accounting law requires'
  }
  return "the institution's own record, kept with the person's name and contact details removed"
}
