-- no transaction
-- What the product's triggers derive: the audit log with its chain, the sensitive reads with theirs, the ledger's daily balances.
begin;
do $$
declare r record; prev bytea; n bigint; tenant uuid := :inst; chain text; newid uuid; s bytea; h bytea;
begin
  chain := tenant::text;
  select c.seq, c.hash into n, prev from audit_chain c where institution_id = tenant order by seq desc limit 1;
  if not found then n := 0; prev := campusos_audit_genesis(chain); end if;
  for r in select a.*, u.email from load_seed.audit a left join users u on u.id = a.actor order by a.at loop
    n := n + 1; newid := gen_random_uuid(); s := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());
    h := campusos_audit_hash(prev, chain, n, newid, r.at, tenant, r.actor, r.module, r.action, r.entity, r.entity_id, r.email, r.reason, r.detail, s);
    insert into audit_log (id, institution_id, actor_id, actor_email, module_id, action, entity, entity_id, reason, detail, at, salt) values (newid, tenant, r.actor, r.email, r.module, r.action, r.entity, r.entity_id, r.reason, r.detail, r.at, s);
    insert into audit_chain (audit_id, institution_id, seq, prev_hash, hash, sealed_at) values (newid, tenant, n, prev, h, r.at);
    prev := h;
  end loop;
  chain := 'reads:' || tenant;
  select c.seq, c.hash into n, prev from sensitive_reads c where institution_id = tenant order by seq desc limit 1;
  if not found then n := 0; prev := campusos_audit_genesis(chain); end if;
  for r in select * from load_seed.reads order by at loop
    n := n + 1; newid := gen_random_uuid(); s := uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid());
    h := campusos_audit_hash(prev, chain, n, newid, r.at, tenant, r.reader, r.module, r.kind, r.entity, r.entity_id, r.subject, r.purpose, null::jsonb, s);
    insert into sensitive_reads (id, institution_id, reader_id, subject_id, module_id, kind, entity, entity_id, purpose, at, salt, seq, prev_hash, hash) values (newid, tenant, r.reader, r.subject, r.module, r.kind, r.entity, r.entity_id, r.purpose, r.at, s, n, prev, h);
    prev := h;
  end loop;
end $$;
truncate load_seed.audit, load_seed.reads;
select finance_rebuild_daily_balances(:inst);
commit;
-- next
vacuum analyze;
