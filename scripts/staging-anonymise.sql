-- Anonymise a restored copy for staging (P1-11, decision 389). Run as the owner, in one
-- transaction: PGOPTIONS='-c campusos.anonymise=staging' psql -1 -f this-file.
-- Never on production: it overwrites every person.
DO $$
BEGIN
  IF coalesce(current_setting('campusos.anonymise', true), '') <> 'staging' THEN
    RAISE EXCEPTION 'refusing to anonymise: set campusos.anonymise=staging';
  END IF;
END $$;

-- Offline work (P2-34): device keys, and waiting entries with names and amounts. None is copied.
DELETE FROM public.offline_held;
DELETE FROM public.offline_devices;

CREATE TEMP TABLE staging_people ON COMMIT DROP AS
  SELECT id FROM public.users WHERE erased_at IS NULL;

UPDATE public.users SET erased_at = now() WHERE id IN (SELECT id FROM staging_people);
-- Both functions work per institution: forget_credentials needs app.institution_id set to the person's.
DO $$
DECLARE u record;
BEGIN
  FOR u IN SELECT id, institution_id FROM public.users LOOP
    PERFORM public.campusos_erase_subject(u.id);
    IF u.institution_id IS NOT NULL THEN
      PERFORM set_config('app.institution_id', u.institution_id::text, true);
      PERFORM public.campusos_forget_credentials(u.id);
    END IF;
  END LOOP;
  PERFORM set_config('app.institution_id', '', true);
END $$;
-- Staging needs no production sign-in at all; this also covers people without an institution.
DELETE FROM public.sessions;
DELETE FROM public.accounts;
UPDATE public.users
   SET name = 'Person ' || left(id, 8),
       email = 'person+' || id || '@staging.invalid',
       "emailVerified" = NULL, image = NULL, date_of_birth = NULL, erased_at = NULL
 WHERE id IN (SELECT id FROM staging_people);
UPDATE public.users SET email = 'person+' || id || '@staging.invalid' WHERE id NOT IN (SELECT id FROM staging_people);

-- Assistant events are a disposable trail of production questions (P2-25a1): none is copied.
TRUNCATE public.assistant_events;
DELETE FROM public.device_tokens;
-- The assistant's proposals carry text from the records (P2-31): none is copied, the agents are off, and a request
-- that waited for one of them is closed.
UPDATE public.workflow_requests SET status = 'withdrawn', closed_at = now() WHERE doc_type LIKE 'ai\_%' AND status IN ('pending', 'approved');
DELETE FROM public.ai_proposals;
DELETE FROM public.ai_runs;
UPDATE public.ai_settings SET enabled = false;
DELETE FROM public."verificationToken";
-- An invitation nobody accepted is linked to no user, so the erasure never reached it.
UPDATE public.invitations SET email = 'person+' || id || '@staging.invalid';

-- POS guests (P2-24c). The module may not be installed, and a statement is only planned when it runs.
DO $$
BEGIN
  IF to_regclass('public.pos_guests') IS NOT NULL THEN
    -- The points ledger goes with the profile and the orders forget the guest, as an erasure does.
    DELETE FROM public.pos_guests;
    -- An open delivery order must keep a name, phone and address.
    UPDATE public.pos_orders
       SET guest_name = CASE WHEN guest_name IS NOT NULL THEN 'Guest' END,
           guest_phone = CASE WHEN guest_phone IS NOT NULL THEN '9000000000' END,
           guest_address = CASE WHEN guest_address IS NOT NULL THEN 'Staging address' END
     WHERE guest_name IS NOT NULL OR guest_phone IS NOT NULL OR guest_address IS NOT NULL;
    UPDATE public.pos_receipt_emails SET address = NULL, status = CASE WHEN status = 'pending' THEN 'failed' ELSE status END
     WHERE address IS NOT NULL;
  END IF;
  IF to_regclass('public.pos_table_orders') IS NOT NULL THEN
    UPDATE public.pos_table_orders SET guest_name = NULL WHERE guest_name IS NOT NULL;
  END IF;
END $$;

-- Every other column that holds something about a person (NEW-2102). One line: table, columns, what replaces them.
-- 'handled' is written by a statement above or below; 'generated' follows its column; 'delete' empties the table;
-- any other word that is not one of the named replacements is used as SQL. A column that is empty stays empty.
-- A table or column that is not installed is passed over (NEW-2132). A new column needs a line here or in
-- staging-kept-columns.json, or scripts/staging-anonymise.test.ts fails.
CREATE TEMP TABLE staging_columns (t text, cols text, kind text) ON COMMIT DROP;
INSERT INTO staging_columns VALUES
  ('users', 'name email emailVerified image date_of_birth name_key', 'handled'),
  ('audit_log', 'actor_email reason detail salt', 'handled'),
  ('platform_audit_log', 'actor_email reason detail salt prev_hash hash', 'handled'),
  ('audit_chain', 'prev_hash hash', 'handled'),
  ('sensitive_reads', 'prev_hash hash', 'handled'),
  ('care_requests', '*', 'handled'),
  ('care_results', '*', 'handled'),
  ('care_appointments', '*', 'handled'),
  ('care_notes', '*', 'handled'),
  ('care_shared_results', '*', 'handled'),
  ('offline_devices', '*', 'handled'),
  ('offline_held', '*', 'handled'),
  ('pos_offline_leases', 'release_reason', 'handled'),
  ('pos_offline_lost', 'reason', 'handled'),
  ('pos_series_skips', 'reason', 'handled'),
  ('invitations', 'email', 'handled'),
  ('payments_attempts', 'token checkout_url next_check_at', 'handled'),
  ('payments_captures', 'resolution', 'handled'),
  ('payments_connections', 'label sealed sealed_pending settings_pending state', 'handled'),
  ('payments_attempts', 'gateway_ref', 'unique'),
  ('payments_captures', 'gateway_payment_id', 'unique'),
  ('payments_connections', 'settings', 'json'),
  ('learn_posts', 'title body link_url withdraw_reason', 'handled'),
  ('learn_submissions', 'body feedback', 'handled'),
  ('learn_spaces', 'title', 'text'),
  ('learn_extensions', 'reason', 'text'),
  ('learn_trainings', 'body link_url', 'handled'),
  ('learn_training_groups', '*', 'handled'),
  ('learn_enrolments', 'person_name note cancel_reason', 'handled'),
  -- The keys of repeated requests only serve a repeat.
  ('attendance_idempotency_keys', '*', 'delete'),
  ('fee_idempotency_keys', '*', 'delete'),
  ('learn_idempotency_keys', '*', 'delete'),
  ('learn_units', 'title', 'handled'),
  ('learn_items', 'title body link_url', 'handled'),
  ('learn_files', 'name', 'handled'),
  ('learn_files', 'sha256', 'sha0'),
  ('pos_idempotency_keys', '*', 'delete'),
  ('projects_idempotency_keys', '*', 'delete'),
  ('pos_bills', 'snapshot_hash', 'hex'),
  ('hr_leave_policies', 'code', 'unique'),
  ('hr_leave_policies', 'name', '''Leave policy '' || nextval(''staging_seq'')'),
  ('hr_expense_claim_lines', 'category', 'text'),
  ('hr_salary_structures', 'name', '''Structure '' || code'),
  ('hostel_condition_checks', 'item', 'unique'),
  ('pos_guests', '*', 'handled'),
  ('pos_orders', 'guest_name guest_phone guest_address', 'handled'),
  ('pos_table_orders', 'guest_name', 'handled'),
  ('pos_receipt_emails', 'address', 'handled'),
  ('accounts', '*', 'delete'),
  ('sessions', '*', 'delete'),
  ('verificationToken', '*', 'delete'),
  ('device_tokens', '*', 'delete'),
  -- The product keeps the record of opened meetings for a short time only.
  ('meetings_opens', '*', 'delete'),
  -- Meeting links are emptied.
  ('meetings', 'title note', 'text'),
  ('meetings', 'url', 'null'),
  ('assistant_events', '*', 'delete'),
  ('ai_proposals', '*', 'delete'),
  ('ai_runs', '*', 'delete'),
  ('auth_mfa', '*', 'delete'),
  ('background_jobs', '*', 'delete'),
  ('rate_limit_counters', '*', 'delete'),
  ('attendance_offline_credentials', '*', 'delete'),
  ('invitations', 'revoke_reason', 'text'),
  ('invitations', 'token_hash', 'hex'),
  ('breach_incidents', 'description likely_impact measures', 'text'),
  ('notifications', 'title body', 'text'),
  ('sensitive_reads', 'purpose', 'text'),
  ('sensitive_reads', 'salt', 'null'),
  ('academic_class_changes', 'reason withdraw_reason', 'text'),
  ('academic_course_completions', 'note', 'text'),
  ('academic_prerequisite_waivers', 'reason', 'text'),
  ('academic_student_profiles', 'roll_no registration_no', 'unique'),
  ('academic_student_profiles', 'roll_key registration_key', 'generated'),
  ('academic_student_profiles', 'address_line city state postal_code emergency_contact', 'text'),
  ('academic_student_profiles', 'phone', 'phone'),
  ('academic_student_profiles', 'apaar_id', 'lpad(nextval(''staging_seq'')::text, 12, ''0'')'),
  ('academic_student_profiles', 'category', 'null'),
  ('admissions_applications', 'applicant_name reason', 'text'),
  ('admissions_applications', 'applicant_email', 'email'),
  ('admissions_applications', 'date_of_birth category', 'null'),
  ('admissions_enquiries', 'name note', 'text'),
  ('admissions_enquiries', 'email', 'email'),
  ('admissions_enquiries', 'phone', 'phone'),
  ('alumni_profiles', 'qualification employer', 'text'),
  ('alumni_profiles', 'contact_email', 'email'),
  ('attendance_excuses', 'reason revoke_reason', 'text'),
  ('attendance_records', 'override_reason', 'text'),
  ('attendance_records', 'latitude longitude accuracy_m', 'null'),
  ('attendance_records', 'payload_hash', 'hex'),
  ('attendance_sessions', 'token_secret', 'hex'),
  ('attendance_devices', 'label public_key', 'text'),
  ('attendance_devices', 'device_hash', 'hex'),
  ('attendance_excuses', 'kind', '''other'''),
  ('finance_parties', 'code', 'unique'),
  ('reports_reports', 'spec', 'jsonb_set(spec, ''{filters}'', coalesce((SELECT jsonb_agg(f || ''{"value":""}'') FROM jsonb_array_elements(spec->''filters'') f), ''[]''))'),
  ('care_settings', 'crisis_line contact minor_basis_note', 'text'),
  ('ceremony_certificates', 'serial verification_code', 'unique'),
  ('ceremony_certificates', 'student_name cancel_reason', 'text'),
  ('ceremony_certificates', 'audit', 'json'),
  ('ceremony_holds', 'reason clear_reason', 'text'),
  ('ceremony_transfer_certificates', 'cancel_reason', 'text'),
  ('ceremony_transfer_payloads', 'snapshot', 'jsonb_build_object(''format'', ''cbse_annexure_i_v1'')'),
  ('chat_attachments', 'name', 'text'),
  ('chat_conversations', 'name topic', 'text'),
  ('chat_message_versions', 'body', 'text'),
  ('chat_messages', 'body', 'text'),
  ('crm_activities', 'summary', 'text'),
  ('crm_leads', 'title company contact_name notes lost_note', 'text'),
  ('crm_leads', 'email', 'email'),
  ('crm_leads', 'phone', 'phone'),
  ('crm_leads', 'gstin', 'gstin'),
  ('crm_notes', 'body', 'text'),
  ('documents_files', 'title', 'text'),
  ('documents_files', 'authority_ref', 'text'),
  ('documents_files', 'body', 'bytes'),
  ('documents_files', 'sha256', 'sha0'),
  ('documents_sign_requests', 'code_digest recipient_digest', 'hex'),
  ('documents_signatures', 'sha256', 'sha0'),
  ('enrollment_registration_events', 'reason', 'text'),
  ('exam_backlog_bookings', 'cancel_reason', 'text'),
  ('exam_enrolments', 'cancel_reason', 'text'),
  ('exam_enrolments', 'confirmed', 'json'),
  ('exam_question_papers', 'file_name', 'text'),
  ('exam_question_papers', 'content', 'bytes'),
  ('exam_question_papers', 'size_bytes', 'one'),
  ('exam_question_papers', 'sha256', 'sha0'),
  ('exam_report_card_templates', 'template', 'json'),
  ('exam_report_card_versions', 'payload', 'json'),
  ('fee_bank_accounts', 'account_name', 'text'),
  ('fee_bank_accounts', 'account_number', 'acct'),
  ('fee_bank_accounts', 'ifsc', 'ifsc'),
  ('fee_bank_accounts', 'upi_vpa', '''staging@invalid'''),
  ('fee_charge_credit_notes', 'reason', 'text'),
  ('fee_demand_letters', 'addressee purpose', 'text'),
  ('fee_demand_letters', 'content', 'json'),
  ('fee_invoices', 'void_reason', 'text'),
  ('fee_letter_settings', 'signatory_name opening closing', 'text'),
  ('fee_payments', 'reference', 'unique'),
  ('fee_payments', 'breakup', 'json'),
  ('fee_payments', 'notes void_reason', 'text'),
  ('fee_payments', 'drawer_ifsc', 'ifsc'),
  ('fee_payments', 'drawer_account', 'acct'),
  ('fee_receipt_repairs', 'request_reason decision_reason', 'text'),
  -- A gateway refund's reference has no space and is its own on its clearing account.
  ('fee_refunds', 'reference', 'unique'),
  ('fee_refunds', 'reason', 'text'),
  ('fee_scholarship_awards', 'reason revoked_reason', 'text'),
  ('fee_student_charges', 'label cancel_reason', 'text'),
  ('fee_transfer_claims', 'remitter_bank remitter_branch account_holder bank_reference decision_note', 'text'),
  ('fee_transfer_claims', 'remitter_ifsc', 'ifsc'),
  ('fee_transfer_claims', 'contact_phone', 'phone'),
  ('fee_transfer_claims', 'utr', 'lpad(nextval(''staging_seq'')::text, CASE WHEN drawer_account IS NOT NULL THEN 6 ELSE 12 END, ''0'')'),
  ('fee_transfer_claims', 'drawer_account', 'acct'),
  ('fee_waivers', 'reason', 'text'),
  ('feedback_answers', 'comment', 'text'),
  ('finance_approvals', 'note', 'text'),
  ('finance_asset_events', 'note', 'text'),
  ('finance_assets', 'note cancel_reason', 'text'),
  ('finance_bank_accounts', 'branch', 'text'),
  ('finance_bank_accounts', 'account_number', 'acct'),
  ('finance_bank_accounts', 'ifsc', 'ifsc'),
  ('finance_bank_rules', 'contains', 'text'),
  ('finance_bank_statement_lines', 'description reference note', 'text'),
  ('finance_bank_statements', 'file_name', 'text'),
  ('finance_budgets', 'note', 'text'),
  ('finance_fiscal_years', 'reopened_reason', 'text'),
  ('finance_funds', 'grantor sanction_ref note', 'text'),
  ('finance_gstr2b_lines', 'supplier_gstin supplier_gstin_raw', 'gstin'),
  ('finance_gstr2b_lines', 'supplier_name', 'text'),
  ('finance_gstr2b_returns', 'file_name', 'text'),
  ('finance_gstr2b_returns', 'skipped', 'json'),
  ('finance_invoice_lines', 'description', 'text'),
  ('finance_invoices', 'memo terms cancel_reason', 'text'),
  ('finance_journal_entries', 'memo', 'text'),
  ('finance_journal_lines', 'memo', 'text'),
  ('finance_journal_voucher_lines', 'memo', 'text'),
  ('finance_journals', 'memo reference cancel_reason', 'text'),
  ('finance_material_request_lines', 'note', 'text'),
  ('finance_material_requests', 'reason cancel_reason', 'text'),
  ('finance_order_closures', 'reason', 'text'),
  ('finance_order_lines', 'description', 'text'),
  ('finance_orders', 'terms memo cancel_reason', 'text'),
  ('finance_parties', 'name address foreign_tax_id foreign_address msme_number', 'text'),
  ('finance_parties', 'email', 'email'),
  ('finance_parties', 'phone', 'phone'),
  ('finance_parties', 'gstin', 'gstin'),
  ('finance_parties', 'pan', 'pan'),
  ('finance_parties', 'bank_account', 'acct'),
  ('finance_parties', 'ifsc', 'ifsc'),
  ('finance_payments', 'instrument_no reference memo cancel_reason', 'text'),
  ('finance_periods', 'reopened_reason reopen_request_reason', 'text'),
  ('finance_receipts', 'challan_no transporter memo cancel_reason', 'text'),
  ('finance_rfqs', 'terms cancel_reason', 'text'),
  ('finance_stock_entries', 'memo cancel_reason', 'text'),
  ('finance_supplier_quotations', 'terms cancel_reason', 'text'),
  ('finance_tds_challans', 'void_reason', 'text'),
  ('finance_tds_deductor', 'address1 address2 address3 address4 address5 responsible_name responsible_address1 responsible_address2 responsible_address3 responsible_address4 responsible_address5', 'text'),
  ('finance_tds_deductor', 'email responsible_email', 'email'),
  ('finance_tds_deductor', 'phone responsible_phone', 'phone'),
  ('finance_tds_deductor', 'pincode responsible_pincode', '''100000'''),
  ('finance_tds_deductor', 'responsible_pan', 'pan'),
  ('guardian_consents', 'note', 'text'),
  ('helpdesk_cases', 'subject description resolution', 'text'),
  ('helpdesk_messages', 'body', 'text'),
  ('hostel_check_ins', 'note', 'text'),
  ('hostel_condition_checks', 'note damage_reason', 'text'),
  ('hostel_curfew_cases', 'note', 'text'),
  ('hostel_discipline', 'reason withdraw_reason', 'text'),
  ('hostel_late_passes', 'reason', 'text'),
  ('hostel_late_stay_windows', 'reason', 'text'),
  ('hostel_leaves', 'reason', 'text'),
  ('hostel_mess_ratings', 'comment', 'text'),
  ('hostel_mess_rebates', 'reason decision_note', 'text'),
  ('hostel_presence_log', 'detail', 'json'),
  ('hostel_room_requests', 'reason decision_reason', 'text'),
  ('hostel_ticket_events', 'reason', 'text'),
  ('hostel_ticket_events', 'detail', 'json'),
  ('hostel_ticket_photos', 'name', 'text'),
  ('hostel_ticket_photos', 'content', 'bytes'),
  ('hostel_ticket_photos', 'size', 'one'),
  ('hostel_ticket_photos', 'sha256', 'sha0'),
  ('hostel_tickets', 'title description resolution_note rating_comment', 'text'),
  ('hostel_visitors', 'name relation purpose', 'text'),
  ('hostel_visitors', 'phone', 'phone'),
  ('hr_appraisal_feedback', 'strengths improvements', 'text'),
  ('hr_appraisal_kras', 'self_comment reviewer_comment', 'text'),
  ('hr_appraisals', 'self_summary reviewer_summary', 'text'),
  ('hr_comp_off_requests', 'reason decision_note', 'text'),
  ('hr_employee_advances', 'purpose', 'text'),
  ('hr_employment_changes', 'reason', 'text'),
  ('hr_expense_claim_lines', 'description receipt_ref', 'text'),
  ('hr_expense_claims', 'title decision_note', 'text'),
  ('hr_goals', 'title description', 'text'),
  ('hr_interview_feedback', 'notes', 'text'),
  ('hr_job_applicants', 'name notes source', 'text'),
  ('hr_job_applicants', 'email', 'email'),
  ('hr_job_applicants', 'phone', 'phone'),
  ('hr_job_requisitions', 'reason decision_note', 'text'),
  ('hr_leave_allocations', 'reason', 'text'),
  ('hr_leave_encashments', 'reason', 'text'),
  ('hr_leave_requests', 'reason decision_note', 'text'),
  ('hr_onboarding_activities', 'note', 'text'),
  ('hr_payroll_runs', 'failures', 'json'),
  ('hr_payslip_reissues', 'snapshot', 'json'),
  ('hr_payslip_reissues', 'reason', 'text'),
  ('hr_payslips', 'statutory tax', 'json'),
  ('hr_pay_components', 'label', '''Component '' || code'),
  ('hr_salary_structure_lines', 'label', '''Component '' || code'),
  ('mentor_leave_types', 'name', '''Leave type '' || nextval(''staging_seq'')'),
  ('hr_gratuity_valuations', 'reference', 'unique'),
  ('hr_onboarding_templates', 'name note', 'text'),
  ('hr_onboarding_template_activities', 'title owner', 'text'),
  ('hr_onboardings', 'template_name', 'text'),
  ('hr_onboarding_activities', 'title owner', 'text'),
  -- Leave types get neutral codes and names.
  ('hr_leave_types', 'code', 'unique'),
  ('hr_leave_types', 'name', '''Leave type '' || nextval(''staging_seq'')'),
  ('parent_links', 'relation', 'text'),
  ('parent_guardian_invites', 'relation', 'text'),
  ('projects_projects', 'name', '''Project '' || code'),
  ('projects_milestones', 'name', '''Milestone '' || nextval(''staging_seq'')'),
  ('crm_teams', 'name', '''Team '' || nextval(''staging_seq'')'),
  ('fee_bank_accounts', 'label', '''Account '' || nextval(''staging_seq'')'),
  ('academic_course_equivalences', 'note', 'text'),
  -- The reference of an entry made by hand is typed; the others point at records.
  ('finance_journal_entries', 'source_ref', 'CASE WHEN source_module = ''manual'' AND source_ref !~ ''^reversal:[0-9a-f-]{36}$'' THEN ''manual-'' || nextval(''staging_seq'') ELSE source_ref END'),
  ('hr_remittances', 'challan_ref', 'unique'),
  ('hr_remittances', 'note void_reason', 'text'),
  ('hr_salary_payments', 'reference', 'text'),
  ('hr_salary_withholdings', 'reason', 'text'),
  ('hr_separations', 'reason exit_interview_notes', 'text'),
  ('hr_shift_requests', 'reason decision_note', 'text'),
  ('hr_staff', 'employee_code', 'unique'),
  ('hr_staff', 'name', 'text'),
  ('hr_staff', 'email', 'email'),
  ('hr_staff', 'phone', 'phone'),
  ('hr_staff', 'pan', 'pan'),
  ('hr_staff', 'uan', '''000000000000'''),
  ('hr_staff', 'esi_number', '''0000000000'''),
  ('hr_staff', 'bank_account', 'acct'),
  ('hr_staff', 'bank_ifsc', 'ifsc'),
  ('library_loans', 'fine_waiver_reason', 'text'),
  ('mentor_assignments', 'reason', 'text'),
  ('mentor_leave_applications', 'purpose place_of_visit document_name decision_note', 'text'),
  ('mentor_leave_applications', 'contact_phone', 'phone'),
  ('mentor_leave_applications', 'document', 'bytes'),
  ('mentor_leave_applications', 'document_size', 'one'),
  ('mentor_leave_applications', 'document_sha256', 'sha0'),
  ('mentor_messages', 'body', 'text'),
  ('mentor_notes', 'body', 'text'),
  ('notice_attachments', 'name', 'text'),
  ('notice_attachments', 'content', 'bytes'),
  ('notice_attachments', 'size', 'one'),
  ('notice_attachments', 'sha256', 'sha0'),
  ('notices', 'title body', 'text'),
  ('parent_links', 'refused_reason', 'text'),
  ('placement_applications', 'eligibility', 'json'),
  ('placement_results', 'note', 'text'),
  ('pos_approvals', 'reason decision_note', 'text'),
  ('pos_approvals', 'binding', 'json'),
  ('pos_bills', 'buyer_name buyer_address', 'text'),
  ('pos_bills', 'buyer_gstin', 'gstin'),
  ('pos_bill_lines', 'detail', 'text'),
  ('pos_kot_lines', 'detail', 'text'),
  ('feedback_forms', 'cancel_reason', 'text'),
  ('feedback_windows', 'cancel_reason', 'text'),
  ('quiz_quizzes', 'cancel_reason', 'text'),
  ('pos_cash_movements', 'reason', 'text'),
  ('pos_checkouts', 'abandon_reason', 'text'),
  ('pos_credit_notes', 'reason', 'text'),
  ('pos_order_lines', 'note', 'text'),
  ('pos_orders', 'cancel_reason', 'text'),
  ('pos_postings', 'override_reason exception_message', 'text'),
  ('pos_receipt_emails', 'last_error', 'text'),
  ('pos_refunds', 'reference', '''redacted'''),
  ('pos_sessions', 'variance_reason', 'text'),
  ('pos_table_orders', 'reject_reason', 'text'),
  ('pos_table_orders', 'lines', 'json'),
  ('pos_table_orders', 'ref_hash', 'hex'),
  ('pos_tables', 'qr_token_hash', 'hex'),
  ('pos_tenders', 'reference', 'unique'),
  ('pos_tenders', 'match_note', 'text'),
  ('pos_wastage', 'reason', 'text'),
  ('projects_costings', 'reverse_reason', 'text'),
  ('projects_projects', 'description', 'text'),
  ('projects_tasks', 'title description', 'text'),
  ('projects_timesheets', 'description decision_note', 'text'),
  ('quiz_extensions', 'reason', 'text'),
  ('quiz_responses', 'answer', 'json'),
  ('quiz_responses', 'override_reason', 'text'),
  ('regulator_nad_batch_rows', 'subject_key match_key', 'unique'),
  ('regulator_nad_batch_rows', 'remarks', 'text'),
  ('regulator_nad_batches', 'file_name', 'text'),
  ('regulator_nad_batches', 'file_bytes', 'bytes'),
  ('regulator_nad_batches', 'file_sha256', 'sha0'),
  ('regulator_nad_batches', 'blocked', '''[]'''),
  ('regulator_nad_records', 'subject_key', 'unique'),
  ('regulator_nad_records', 'remarks', 'text'),
  ('regulator_progressions', 'detail', 'text'),
  ('regulator_staff_facts', 'gender social_category religion', 'null'),
  ('regulator_staff_facts', 'pwbd', 'false'),
  ('regulator_student_facts', 'name_as_aadhaar', 'text'),
  ('regulator_student_facts', 'gender religion disability_code disability_certificate disability_percent domicile_state mother_tongue pen', 'null'),
  ('regulator_student_facts', 'nationality', '''IN'''),
  ('regulator_student_facts', 'pwbd rte_admitted bpl', 'false'),
  ('reports_runs', 'rows', '''[]'''),
  ('skill_assessments', 'evidence', 'text'),
  ('timetable_pins', 'note', 'text'),
  ('timetable_runs', 'teachers issues unplaced', 'json'),
  ('timetable_teachers', 'note', 'text'),
  ('timetable_unavailable', 'reason', 'text'),
  ('transport_assignments', 'release_reason', 'text'),
  ('workflow_decisions', 'note', 'text'),
  ('workflow_delegations', 'reason', 'text'),
  ('workflow_requests', 'title', 'text'),
  ('workflow_requests', 'payload', 'json'),
  ('finance_accounts', 'name', '''Account '' || code'),
  ('finance_accounts', 'description', 'text'),
  ('finance_cost_centers', 'name', '''Cost centre '' || code'),
  ('finance_funds', 'name', '''Fund '' || code'),
  ('finance_assets', 'name', '''Asset '' || coalesce(number, left(id::text, 8))'),
  ('fee_scholarships', 'name', '''Scholarship '' || code'),
  ('reports_reports', 'name', '''Report '' || left(id::text, 8)'),
  ('hr_staff', 'designation', 'text'),
  ('hr_employment_changes', 'from_designation to_designation', 'text'),
  ('hr_job_offers', 'designation', 'text'),
  ('hr_job_requisitions', 'designation', 'text'),
  ('care_counsellors', 'title', 'text'),
  ('finance_tds_deductor', 'responsible_designation', 'text'),
  ('fee_letter_settings', 'signatory_title', 'text'),
  -- An applicant leads to the opening, and the opening names the post.
  ('hr_job_openings', 'title description', 'text'),
  -- A saved chart may carry a title and filter values that someone typed; its version number stays.
  ('charts_definitions', 'definition', 'json'),
  -- Payslip lines get neutral labels.
  ('hr_payslips', 'lines', 'coalesce((SELECT jsonb_agg(CASE WHEN x ? ''label'' THEN x || jsonb_build_object(''label'', CASE WHEN x ? ''advanceId'' THEN ''Advance recovery'' ELSE concat_ws('' '', ''Component'', x->>''code'') END) ELSE x END ORDER BY o) FROM jsonb_array_elements(lines) WITH ORDINALITY AS a(x, o)), ''[]'')');

CREATE TEMP SEQUENCE staging_seq;

-- Every text in a stored document is replaced; ids, numbers and the shape stay.
CREATE FUNCTION pg_temp.staging_scrub(j jsonb) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT CASE jsonb_typeof(j)
    WHEN 'object' THEN coalesce((SELECT jsonb_object_agg(key, pg_temp.staging_scrub(value)) FROM jsonb_each(j)), '{}'::jsonb)
    WHEN 'array' THEN coalesce((SELECT jsonb_agg(pg_temp.staging_scrub(value) ORDER BY ordinality) FROM jsonb_array_elements(j) WITH ORDINALITY), '[]'::jsonb)
    WHEN 'string' THEN CASE WHEN j #>> '{}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN j ELSE '"redacted"'::jsonb END
    ELSE j
  END
$f$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT t FROM staging_columns WHERE kind = 'delete' LOOP
    IF to_regclass(format('public.%I', r.t)) IS NOT NULL THEN
      EXECUTE format('DELETE FROM public.%I', r.t);
    END IF;
  END LOOP;
END $$;

-- Row triggers guard records against change; the copy is rewritten without them.
SET LOCAL session_replication_role = replica;
DO $$
DECLARE r record; sets text;
BEGIN
  FOR r IN SELECT DISTINCT t FROM staging_columns WHERE kind NOT IN ('handled', 'generated', 'delete') LOOP
    SELECT string_agg(format('%1$I = CASE WHEN %1$I IS NULL THEN %1$I ELSE %2$s END', c.col,
        CASE c.kind
          WHEN 'text' THEN quote_literal('redacted for staging')
          WHEN 'unique' THEN '''x-'' || (1000000 + nextval(''staging_seq''))'
          WHEN 'email' THEN '''row-'' || nextval(''staging_seq'') || ''@staging.invalid'''
          WHEN 'phone' THEN quote_literal('9000000000')
          WHEN 'acct' THEN 'lpad(nextval(''staging_seq'')::text, 12, ''0'')'
          WHEN 'ifsc' THEN quote_literal('XXXX0000000')
          WHEN 'pan' THEN quote_literal('AAAAA0000A')
          WHEN 'gstin' THEN quote_literal('00AAAAA0000A1Z0')
          WHEN 'hex' THEN 'md5(nextval(''staging_seq'')::text) || md5(nextval(''staging_seq'')::text)'
          WHEN 'bytes' THEN '''\x00''::bytea'
          WHEN 'sha0' THEN 'encode(sha256(''\x00''::bytea), ''hex'')'
          WHEN 'one' THEN '1'
          WHEN 'zero' THEN '0'
          WHEN 'false' THEN 'false'
          WHEN 'null' THEN 'NULL'
          WHEN 'json' THEN format('pg_temp.staging_scrub(%I)', c.col)
          ELSE c.kind
        END), ', ')
      INTO sets
      FROM (SELECT s.t, s.kind, unnest(string_to_array(s.cols, ' ')) AS col FROM staging_columns s
             WHERE s.t = r.t AND s.kind NOT IN ('handled', 'generated', 'delete')) c
      JOIN information_schema.columns i ON i.table_schema = 'public' AND i.table_name = c.t AND i.column_name = c.col;
    IF sets IS NOT NULL THEN
      EXECUTE format('UPDATE public.%I SET %s', r.t, sets);
    END IF;
  END LOOP;
END $$;
SET LOCAL session_replication_role = origin;

SET LOCAL session_replication_role = replica;
-- Offline billing releases (P2-24b): the reason is staff-written text. Its tables refuse updates, hence the role above.
DO $$
BEGIN
  IF to_regclass('public.pos_offline_leases') IS NOT NULL THEN
    UPDATE public.pos_offline_leases SET release_reason = 'redacted for staging' WHERE release_reason IS NOT NULL;
    UPDATE public.pos_offline_lost SET reason = 'redacted for staging';
  END IF;
  IF to_regclass('public.pos_series_skips') IS NOT NULL THEN
    UPDATE public.pos_series_skips SET reason = 'redacted for staging';
  END IF;
END $$;
-- The salt goes with the content it covered.
UPDATE public.audit_log SET detail = NULL, actor_email = NULL, reason = 'redacted for staging', salt = NULL;
UPDATE public.platform_audit_log SET detail = NULL, actor_email = NULL, reason = 'redacted for staging', salt = NULL;
-- A teacher's words name people, and a withdrawn post is final, so its triggers are off here too.
DO $$
BEGIN
  IF to_regclass('public.learn_posts') IS NOT NULL THEN
    UPDATE public.learn_posts SET title = 'Removed for staging', body = '', link_url = NULL,
      withdraw_reason = CASE WHEN withdraw_reason IS NOT NULL THEN 'removed for staging' END;
  END IF;
  IF to_regclass('public.learn_submissions') IS NOT NULL THEN
    UPDATE public.learn_submissions SET body = 'Removed for staging', feedback = CASE WHEN feedback IS NOT NULL THEN 'Removed for staging' END;
  END IF;
  -- Files of homework (P2-39 d): every byte goes, and the names with them.
  IF to_regclass('public.learn_files') IS NOT NULL THEN
    IF to_regclass('public.documents_files') IS NOT NULL THEN DELETE FROM public.documents_files WHERE scope = 'learning'; END IF;
    UPDATE public.learn_files SET name = 'file', document_id = NULL, freed_at = coalesce(freed_at, now());
  END IF;
  -- Material (P2-39 e). Removed material is final, and is rewritten all the same.
  IF to_regclass('public.learn_items') IS NOT NULL THEN
    UPDATE public.learn_units SET title = 'Unit';
    UPDATE public.learn_items SET title = 'Removed for staging',
      body = CASE kind WHEN 'page' THEN 'Removed for staging' ELSE '' END,
      link_url = CASE kind WHEN 'link' THEN 'https://example.com/' END;
  END IF;
END $$;
-- Staff training (P2-39 g): titles, texts, links, groups, names, notes and reasons are all typed by people. A closed
-- training and a finished record are final, so this runs with the triggers off too.
DO $$
BEGIN
  IF to_regclass('public.learn_enrolments') IS NOT NULL THEN
    UPDATE public.learn_spaces SET title = 'Training' WHERE kind = 'training';
    UPDATE public.learn_trainings SET body = '', link_url = NULL;
    DELETE FROM public.learn_training_groups;
    UPDATE public.learn_enrolments SET person_name = 'Person', note = CASE WHEN note IS NOT NULL THEN 'removed' END,
      cancel_reason = CASE WHEN cancel_reason IS NOT NULL THEN 'removed for staging' END;
  END IF;
END $$;
-- Who asked for counselling or took a questionnaire is not copied, nor the trace of it (NEW-2158). Children first:
-- foreign keys do not cascade here. The counselling team, the questionnaires and the settings stay.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['care_shared_results', 'care_appointments', 'care_notes', 'care_results', 'care_requests'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DELETE FROM public.%I', t);
    END IF;
  END LOOP;
END $$;
DELETE FROM public.notifications WHERE module_id = 'care';
DELETE FROM public.sensitive_reads WHERE module_id = 'care';
-- The chain links its rows to the trail, and no foreign key fires here: the links go first.
DELETE FROM public.audit_chain WHERE audit_id IN (SELECT id FROM public.audit_log WHERE module_id = 'care');
DELETE FROM public.audit_log WHERE module_id = 'care';
-- Grievance cases are not copied, with their messages and audit rows. Children first.
DO $$
BEGIN
  IF to_regclass('public.helpdesk_cases') IS NOT NULL THEN
    DELETE FROM public.audit_chain WHERE audit_id IN (SELECT id FROM public.audit_log WHERE module_id = 'helpdesk'
      AND entity_id IN (SELECT id::text FROM public.helpdesk_cases WHERE kind = 'grievance'));
    DELETE FROM public.audit_log WHERE module_id = 'helpdesk'
      AND entity_id IN (SELECT id::text FROM public.helpdesk_cases WHERE kind = 'grievance');
    DELETE FROM public.helpdesk_messages WHERE case_id IN (SELECT id FROM public.helpdesk_cases WHERE kind = 'grievance');
    DELETE FROM public.helpdesk_cases WHERE kind = 'grievance';
  END IF;
END $$;
-- Consents to counselling self-checks are not copied, with their audit rows.
DELETE FROM public.audit_chain WHERE audit_id IN (SELECT id FROM public.audit_log WHERE entity = 'guardian_consents'
  AND entity_id IN (SELECT id::text FROM public.guardian_consents WHERE purpose = 'care_self_checks'));
DELETE FROM public.audit_log WHERE entity = 'guardian_consents'
  AND entity_id IN (SELECT id::text FROM public.guardian_consents WHERE purpose = 'care_self_checks');
DELETE FROM public.guardian_consents WHERE purpose = 'care_self_checks';
-- The chain values get random values.
UPDATE public.audit_chain SET prev_hash = sha256(uuid_send(gen_random_uuid())), hash = sha256(uuid_send(gen_random_uuid()));
UPDATE public.platform_audit_log SET prev_hash = sha256(uuid_send(gen_random_uuid())), hash = sha256(uuid_send(gen_random_uuid()));
UPDATE public.sensitive_reads SET prev_hash = sha256(uuid_send(gen_random_uuid())), hash = sha256(uuid_send(gen_random_uuid()));
SET LOCAL session_replication_role = origin;

-- A copy must not be able to take money (P2-20, D2643): no gateway keys, every connection stopped.
DO $$
BEGIN
  IF to_regclass('public.payments_connections') IS NOT NULL THEN
    -- The name of a connection and the closing note of a payment are typed by a person (NEW-2302).
    EXECUTE 'UPDATE public.payments_connections SET sealed = NULL, sealed_pending = NULL, settings_pending = NULL, state = ''stopped'', label = ''Staging connection''';
    EXECUTE 'UPDATE public.payments_captures SET resolution = ''redacted for staging'' WHERE resolution IS NOT NULL';
    -- The token opens production's pay page and checkout_url a real checkout.
    EXECUTE 'UPDATE public.payments_attempts SET token = gen_random_uuid()::text, checkout_url = NULL, next_check_at = NULL';
  END IF;
END $$;
