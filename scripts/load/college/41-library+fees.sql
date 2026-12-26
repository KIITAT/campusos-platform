-- One unpaid library fine in four is moved to the student's fee account in place of money at the desk; it waits there for the next fee invoice.
create table load_seed.moved as
  select l.id, borrower_id, fine_paise, returned_by, l.returned_at + interval '3 days' as at, t.id term, 'Library fine: ' || b.title || ' (' || c.accession_no || ')' as label from library_loans l join library_copies c on c.id = l.copy_id join library_titles b on b.id = c.title_id join academic_terms t on (l.returned_at + interval '3 days')::date between t.starts_on and t.ends_on
   where fine_paise > 0 and fine_paid_at is null and l.returned_at < date ':today' - 4 and hashtext(l.id::text) % 4 = 0;
insert into fee_student_charges (institution_id, student_id, term_id, label, amount_paise, source_module, source_id, created_by, created_at) select :inst, borrower_id, term, label, fine_paise, 'library', id::text, returned_by, at from load_seed.moved order by at;
update library_loans l set fine_paid_at = at, fine_settled_by = 'fee_account' from load_seed.moved m where m.id = l.id;
insert into load_seed.audit select created_at, created_by, 'fees', 'charge', 'fee_student_charges', id::text, label, null::jsonb from fee_student_charges where source_module = 'library'
  union all select at, returned_by, 'library', 'library.fine_settled', 'library_loans', id::text, 'fine of ' || fine_paise || ' paise moved to the fee account', jsonb_build_object('method', 'fee_account', 'finePaise', fine_paise, 'borrowerId', borrower_id) from load_seed.moved;
drop table load_seed.moved;
