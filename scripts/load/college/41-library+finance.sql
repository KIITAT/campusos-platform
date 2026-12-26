-- Library fines taken at the desk, one journal entry each, as the product posts them.
create table load_seed.fine as
  select gen_random_uuid() entry, l.id, fine_paid_at as at, returned_by, fine_paise, fine_settled_by, 'Library fine, ' || u.name || ' (' || t.title || ')' as memo from library_loans l join users u on u.id = l.borrower_id join library_copies c on c.id = l.copy_id join library_titles t on t.id = c.title_id where fine_settled_by in ('cash', 'upi', 'bank_transfer');
insert into finance_journal_entries (id, institution_id, occurred_at, memo, source_module, source_ref, posted_by, created_at, posting_date) select entry, :inst, at, memo, 'library', 'fine:' || id, returned_by, at, at::date from load_seed.fine f order by f.at;
insert into finance_journal_lines (institution_id, entry_id, account_id, debit_paise, credit_paise) select :inst, entry, load_seed.acc(a), greatest(v, 0), greatest(-v, 0) from load_seed.fine, lateral (values (case fine_settled_by when 'cash' then '1000' else '1010' end, fine_paise), ('4100', -fine_paise)) x(a, v) order by at;
drop table load_seed.fine;
