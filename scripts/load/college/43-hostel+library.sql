-- The library's door events of residents who agreed, copied to the hostel's presence log as the product's job does; 90 days, as both modules keep.
create table load_seed.hlib as
  select e.*, a.room_id from library_events e join hostel_allocations a on a.student_id = e.student_id and a.vacated_on is null where exists (select 1 from guardian_consents c where c.student_id = e.student_id and c.purpose = 'hostel_presence' and c.decision = 'given');
insert into hostel_presence_log (institution_id, student_id, at, kind, source, source_ref, detail)
  select :inst, student_id, at, case kind when 'session_started' then 'library_entered' when 'session_ended' then 'library_exited' else 'library_unconfirmed' end, 'library', id::text, jsonb_build_object('method', method, 'sessionId', session_id) from load_seed.hlib order by id;
insert into hostel_event_cursors (institution_id, source, last_id) select :inst, 'library', coalesce(max(id), 0) from library_events;
insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
  select :inst, s.user_id, 'hostel_safety', 'Resident still in library', u.name || ' (' || b.code || '-' || r.number || ') had not checked out when the library closed at 20:00.', '/m/hostel/presence', case when random() < 0.7 then at + interval '15 minutes' end, at from load_seed.hlib e join users u on u.id = e.student_id join hostel_rooms r on r.id = e.room_id join hostel_blocks b on b.id = r.block_id join hostel_warden_scopes s on s.level = 'floor' and s.block_id = b.id and s.floor = r.floor where e.kind = 'session_unconfirmed' order by at;
insert into background_jobs (institution_id, kind, dedupe_key, payload, status, attempts, result, actor_id, completed_at, created_at, worker_id)
  select :inst, 'hostel.consume-library-events', 'hostel.consume-library-events:m' || floor(extract(epoch from g) / 60)::bigint, '{}', 'succeeded', 1, '{"read": 0, "logged": 0, "notified": 0}', load_seed.uid('staff', 1)::text, g + interval '1 second', g, 'worker-1' from generate_series(date_trunc('hour', now()) - interval '6 days 20 hours', now() - interval '5 minutes', interval '1 minute') g;
drop table load_seed.hlib;
