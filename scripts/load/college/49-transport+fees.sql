-- The bus fee of each seat and term, charged to the student's fee account and still waiting for the next fee invoice.
insert into fee_student_charges (institution_id, student_id, term_id, label, amount_paise, source_module, source_id, created_by, created_at)
  select :inst, a.student_id, t.id, 'Transport ' || r.name || ', ' || t.code, r.term_fee_paise, 'transport', a.id || ':' || t.id, load_seed.uid('staff', 2)::text, a.created_at from transport_assignments a join transport_routes r on r.id = a.route_id
    join academic_terms t on t.id = load_seed.uid('term', case when a.created_at < timestamptz '2026-07-01' then 1 else 2 end) where a.created_at < timestamptz '2026-09-01' order by a.created_at;
insert into load_seed.audit select created_at, created_by, 'fees', 'charge', 'fee_student_charges', id::text, label, null from fee_student_charges where source_module = 'transport';
