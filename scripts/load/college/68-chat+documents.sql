-- One message in 2,500 carries a file of some 150 kB, 60 MB a year at 20,000 students; in a real college about one in thirty does, 300 kB each.
create temp table att on commit drop as
  select m.id msg, m.author_id, m.created_at at, load_seed.uid('chatdoc', m.rn) doc, 'minutes-' || m.rn || '.pdf' as name, b.body from (select *, row_number() over (order by created_at) rn from chat_messages where deleted_at is null) m, lateral (select string_agg(uuid_send(gen_random_uuid()), ''::bytea) body from generate_series(1, 9000 + (m.rn % 900)::int)) b where m.rn % 2500 = 17;
insert into documents_files (id, institution_id, subject_user_id, kind, scope, title, media_type, body, sha256, created_at) select doc, :inst, author_id, 'attachment', 'chat', name, 'application/pdf', body, encode(sha256(body), 'hex'), at from att order by at;
insert into chat_attachments (institution_id, message_id, document_id, name) select :inst, msg, doc, name from att order by at;
