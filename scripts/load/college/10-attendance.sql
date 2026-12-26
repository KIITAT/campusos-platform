-- no transaction
-- Period attendance: every timetabled lesson of the year is opened and closed by its teacher; 82 of 100 students are present, 95 of 100 of
-- those by a signed scan of the code, the rest set by hand. Every absence tells the student and the guardians of students who allowed it.
begin;
insert into attendance_settings (institution_id) values (:inst);
insert into attendance_room_geofences (institution_id, room_id, latitude, longitude, radius_m, created_at) select :inst, load_seed.uid('room', r), 20.3 + r * 0.00001, 85.8 + (r % 50) * 0.00002, 80, '2025-08-01' from generate_series(1, :sections) r;
insert into attendance_devices (id, institution_id, user_id, device_hash, label, status, approved_by, approved_at, created_at, public_key)
  select load_seed.uid('device', s.i * 2 + k), :inst, s.id, translate(encode(sha256((s.id || k)::bytea), 'base64'), '+/=', '-_'), (array['Android phone','iPhone'])[1 + s.i % 2], (case k when 0 then 'active' else 'revoked' end)::attendance_device_status,
         case when s.i % 10 = 0 then load_seed.uid('staff', 1)::text end, case when s.i % 10 = 0 then timestamptz '2026-01-20' end, timestamptz '2026-01-06' - k * interval '100 days' + s.i * interval '3 seconds',
         (select public_key from load_seed.device_key) from load_seed.stu s, generate_series(0, 1) k where k = 0 or s.i % 10 = 0;
insert into load_seed.audit select created_at, user_id, 'attendance', 'attendance.device-registered', 'attendance_devices', id::text, 'Registered attendance device', jsonb_build_object('studentId', user_id, 'status', status, 'signed', true) from attendance_devices;
-- Medical, duty and other excuses: two for every student in a year.
insert into attendance_excuses (institution_id, student_id, from_on, to_on, kind, reason, granted_by, granted_at)
  select :inst, s.id, d, d + (s.i % 3), (array['medical','on_duty','other'])[1 + (s.i + k) % 3]::attendance_excuse_kind, (array['Medical certificate from the health centre','Represented the college at a sports meet','Family function, letter from the parents'])[1 + (s.i + k) % 3], load_seed.uid('teacher', 1 + (s.g * 2) % :teachers)::text, d + time '09:30'
    from load_seed.stu s, generate_series(0, 1) k, lateral (select date ':today' - 355 + ((s.i * 37 + k * 170) % 350)::int d) x order by d;
insert into load_seed.audit select granted_at, granted_by, 'attendance', 'attendance.excused', 'attendance_excuses', id::text, reason, null from attendance_excuses;
create unlogged table load_seed.lesson as
  select gen_random_uuid() id, s.t, s.g, s.c, s.per, s.id slot_id, s.off_id, s.teacher, d.d, d.d + time '09:01' + (s.per - 1) * interval '70 minutes' + (s.g % 6) * interval '7 seconds' as at
    from load_seed.slot s join load_seed.days d on d.t = s.t and extract(isodow from d.d) = s.dow
   where not exists (select 1 from academic_class_changes c where c.slot_id = s.id and c.on_date = d.d and c.kind = 'cancelled');
create index on load_seed.lesson (d);
commit;
-- next
begin;
do $$
declare day date;
begin
  for day in select distinct d from load_seed.lesson order by 1 loop
    insert into attendance_sessions (id, institution_id, slot_id, offering_id, opened_by, token_secret, opened_at, closed_at)
      select id, :inst, slot_id, off_id, load_seed.uid('teacher', teacher)::text, left(translate(encode(sha256(id::text::bytea), 'base64'), '+/', '-_'), 43), at, at + interval '9 minutes' from load_seed.lesson where d = day order by at;
    insert into load_seed.audit
      select at, load_seed.uid('teacher', teacher)::text, 'attendance', 'attendance.session-opened', 'attendance_sessions', id::text, 'Opened attendance session', jsonb_build_object('slotId', slot_id, 'offeringId', off_id, 'openedAt', at) from load_seed.lesson where d = day
      union all select at + interval '9 minutes', load_seed.uid('teacher', teacher)::text, 'attendance', 'attendance.session-closed', 'attendance_sessions', id::text, 'Closed attendance session', jsonb_build_object('closedAt', at + interval '9 minutes') from load_seed.lesson where d = day;
    -- One lesson in ten was prepared on the teacher's phone for a room without signal.
    insert into attendance_offline_credentials (id, institution_id, slot_id, offering_id, teacher_id, on_date, starts_at, ends_at, token_secret, window_seconds, room_id, created_at)
      select id, :inst, slot_id, off_id, load_seed.uid('teacher', teacher)::text, d, at, at + interval '1 hour', left(translate(encode(sha256(id::text::bytea), 'base64'), '+/', '-_'), 43), 7, load_seed.uid('room', g), at - interval '14 hours' from load_seed.lesson where d = day and (g + per) % 10 = 0;
    create temp table mark on commit drop as
      select gen_random_uuid() id, l.id lesson, l.c, l.g, l.per, l.at, l.teacher, s.id student, s.i, h % 100 h, h / 100 % 100 h2, l.off_id from load_seed.lesson l join load_seed.stu s using (g), lateral (select abs(hashint8extended(s.i * 1000003::bigint + l.per * 7919 + (l.d - date '2020-01-01'), 0)) h) x where l.d = day;
    insert into attendance_records (id, institution_id, session_id, student_id, method, marked_at, latitude, longitude, accuracy_m, device_id, override_reason, marked_by, anomalies, captured_at, scan_nonce, payload_hash)
      select id, :inst, lesson, student, (case when h2 < 95 then 'scan' else 'manual_override' end)::attendance_mark_method, at + (5 + (i * 13 + per) % 400) * interval '1 second',
             case when h2 < 95 then 20.3 + g * 0.00001 + random() * 0.0003 end, case when h2 < 95 then 85.8 + (g % 50) * 0.00002 + random() * 0.0003 end, case when h2 < 95 then 5 + random() * 25 end, case when h2 < 95 then load_seed.uid('device', i * 2) end,
             case when h2 >= 95 then 'Phone not working, seen in class' end, case when h2 >= 95 then load_seed.uid('teacher', teacher)::text end, '{}',
             case when h2 < 95 then at + (4 + (i * 13 + per) % 400) * interval '1 second' end, case when h2 < 95 then gen_random_uuid() end, case when h2 < 95 then encode(sha256(id::text::bytea), 'hex') end
        from mark where h < 82 order by at + (5 + (i * 13 + per) % 400) * interval '1 second';
    insert into load_seed.audit select at + interval '7 minutes', load_seed.uid('teacher', teacher)::text, 'attendance', 'attendance.override', 'attendance_records', id::text, 'Phone not working, seen in class', jsonb_build_object('sessionId', lesson, 'studentId', student) from mark where h < 82 and h2 >= 95;
    insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
      select :inst, w.who, 'attendance', 'Absent from ' || c.code, u.name || ' was absent from ' || c.code || ' ' || c.title || ' on ' || to_char(m.at, 'FMDD Mon YYYY, HH:MI am') || '.', w.link, case when random() < 0.6 then m.at + random() * interval '10 hours' end, m.at + interval '9 minutes'
        from mark m join academic_offerings o on o.id = m.off_id join academic_courses c on c.id = o.course_id join users u on u.id = m.student,
             lateral (select m.student who, '/m/attendance/me' link union all select parent_id, '/m/parents' from parent_links p where p.student_id = m.student and p.adult_confirmed_at is not null) w
       where m.h >= 82 order by m.at;
    drop table mark;
  end loop;
end $$;
commit;
-- next
begin;
-- A student falls below the required share in about one course in three, once.
insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
  select :inst, w.who, 'attendance', 'Attendance below 75% in ' || c.code, u.name || '''s attendance in ' || c.code || ' ' || c.title || ' is 73%. 4 classes in a row bring it back to 75%.', w.link, x.at + interval '3 hours', x.at
    from load_seed.off o join load_seed.stu s using (g) join academic_courses c on c.id = o.course_id join users u on u.id = s.id,
         lateral (select (case o.t when 1 then date '2026-02-01' else date '2026-08-20' end + (s.i % 90)::int + time '12:00') as at) x,
         lateral (select s.id who, '/m/attendance/me' link union all select parent_id, '/m/parents' from parent_links p where p.student_id = s.id and p.adult_confirmed_at is not null) w
   where (s.i * 7 + o.c * 5 + o.t) % 3 = 0 order by x.at;
drop table load_seed.lesson;
commit;
