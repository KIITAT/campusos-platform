-- Won opportunities turned into a customer and a draft quotation: one in four of those won.
insert into finance_uoms (institution_id, code, name, whole) values (:inst, 'Nos', 'Numbers', true) on conflict do nothing;
insert into finance_items (id, institution_id, code, name, uom, is_stock, hsn_sac, created_at) values (load_seed.uid('crmitem', 1), :inst, 'CRM-SERVICE', 'Training and hall services', 'Nos', false, '999293', '2025-12-20');
create table load_seed.crmwon as select id, company, email, phone, owner_id, expected_value_paise v, won_at + interval '2 hours' as at, gen_random_uuid() quote from crm_leads where status = 'won' and substr(id::text, 1, 1) < '4';
insert into finance_parties (id, institution_id, code, name, is_customer, email, phone, created_at) select id, :inst, 'CRM-' || upper(left(id::text, 8)), company, true, email, phone, at from load_seed.crmwon;
insert into finance_orders (id, institution_id, kind, party_id, posting_date, currency, net_fc, total_fc, total_paise, memo, created_by, created_at) select quote, :inst, 'quotation', id, at::date, 'INR', v, v, v, 'From sales opportunity', owner_id, at from load_seed.crmwon order by load_seed.crmwon.at;
insert into finance_order_lines (institution_id, order_id, seq, item_id, description, qty_milli, rate_fc, amount_fc) select :inst, quote, 1, load_seed.uid('crmitem', 1), 'Training and hall services', 1000, v, v from load_seed.crmwon;
update crm_leads l set party_id = c.id, quotation_id = quote, converted_at = at, item_id = load_seed.uid('crmitem', 1), updated_at = at from load_seed.crmwon c where c.id = l.id;
insert into load_seed.audit select at, owner_id, 'crm', 'lead.converted', 'crm', id::text, 'Won opportunity converted to a customer and a draft quotation', null from load_seed.crmwon;
drop table load_seed.crmwon;
