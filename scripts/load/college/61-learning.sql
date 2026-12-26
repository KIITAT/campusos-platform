-- Homework: six pieces and four diary entries per course and semester (one every other week), two of the six handed in online as text, two ticked off in class, two only set. Fifteen pages or links of material per
-- course, a quarter of them marked as read. Each student is told of new homework once in eight hours, so about sixty messages a year. Kept in load_seed.post for the files that need it.
create unlogged table load_seed.post as
  select row_number() over (order by d, g, c)::int as rn, * from (
    select o.t, o.g, o.c, o.id off_id, o.teacher, k, k <= 6 as homework, k in (2, 4) as online, k in (1, 3) as ticked, load_seed.uid('post', (o.t * 1000000 + o.g * 10 + o.c)::bigint * 100 + k) id, load_seed.uid('space', o.t * 1000000 + o.g * 10 + o.c) space, d.d,
           d.d + time '10:00' + o.c * interval '65 minutes' + (o.g % 50) * interval '1 minute' as at, d.d + 7 + time '17:00' as due, (o.g * 7 + k * 3 + o.c) % 100 = 11 as withdrawn, (o.g * 5 + k + o.c * 3) % 20 = 4 as corrected
      from load_seed.off o cross join generate_series(1, 10) k join load_seed.days d on d.t = o.t and d.n = case when k <= 6 then 8 + (k - 1) * 14 + (o.g * 3 + o.c * 5) % 10 else 5 + (k - 7) * 20 + (o.g + o.c * 7) % 15 end and d.d < date ':today') x;
create index on load_seed.post (g);
insert into learn_settings (institution_id, teacher_files, file_quota_mb, updated_at) values (:inst, true, 51200, '2025-12-27 10:00');
insert into load_seed.audit values ('2025-12-27 10:00', load_seed.uid('staff', 1)::text, 'learning', 'learning.files_settings', 'learn_settings', :inst::text, 'file settings changed', '{"teacherFiles": true, "quotaMb": 51200}');
insert into learn_spaces (id, institution_id, kind, offering_id, created_by, created_at)
  select load_seed.uid('space', t * 1000000 + g * 10 + c), :inst, 'class', id, load_seed.uid('teacher', teacher)::text, case t when 1 then timestamptz '2026-01-05 08:00' else timestamptz '2026-07-20 08:00' end + g * interval '3 seconds' from load_seed.off order by t, g, c;
insert into learn_posts (id, institution_id, space_id, kind, title, body, for_date, due_at, time_zone, revision, created_by, created_at, updated_at, withdrawn_at, withdrawn_by, withdraw_reason, accepts, cutoff_at)
  select p.id, :inst, space, case when homework then 'homework' else 'diary' end, case when homework then 'Exercise ' || p.k || ': ' else 'Class of the day: ' end || left(l.body, 40), a.body || case when homework then ' ' || b.body else '' end, d, case when homework then due end, 'Asia/Kolkata',
         case when corrected then 2 else 1 end, load_seed.uid('teacher', teacher)::text, at, case when corrected then at + interval '40 minutes' else at end, case when withdrawn then at + interval '2 hours' end, case when withdrawn then load_seed.uid('teacher', teacher)::text end,
         case when withdrawn then 'Posted to the wrong class' end, case when online then 'text' else 'none' end, case when online and g % 5 = 0 then due + interval '2 days' end
    from load_seed.post p join load_seed.line l on l.k = 1 + rn % 20000 join load_seed.line a on a.k = 1 + rn * 7 % 20000 join load_seed.line b on b.k = 1 + rn * 13 % 20000 order by p.at;
insert into load_seed.audit select created_at, created_by, 'learning', 'learning.posted', 'learn_posts', p.id::text, initcap(kind) || ' posted', jsonb_build_object('kind', kind, 'target', 'class:' || q.off_id, 'forDate', for_date, 'dueAt', due_at, 'accepts', accepts, 'cutoffAt', cutoff_at) from learn_posts p join load_seed.post q using (id)
  union all select updated_at, created_by, 'learning', 'learning.corrected', 'learn_posts', id::text, initcap(kind) || ' corrected', jsonb_build_object('old', jsonb_build_object('title', title, 'body', left(body, -20), 'link', null, 'dueAt', due_at, 'accepts', accepts, 'cutoffAt', cutoff_at), 'new', jsonb_build_object('title', title, 'body', body, 'link', null, 'dueAt', due_at, 'accepts', accepts, 'cutoffAt', cutoff_at)) from learn_posts where revision > 1
  union all select withdrawn_at, withdrawn_by, 'learning', 'learning.withdrawn', 'learn_posts', id::text, withdraw_reason, null from learn_posts where withdrawn_at is not null;
-- The first homework of a class on a day alerts it; the others of that day fall within the eight hours.
create unlogged table load_seed.alert as select distinct on (g, d) g, d, at from load_seed.post where homework order by g, d, at;
insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
  select :inst, s.id, 'learning', 'New homework', 'New homework is posted. Open your homework list to see it.', '/m/learning/me', case when x.r < 0.7 then least(a.at + x.r * interval '20 hours', timestamptz ':today') end, a.at from load_seed.alert a join load_seed.stu s using (g), lateral (select random() + s.i * 0 as r) x order by a.at;
insert into learn_alerts (institution_id, student_id, alerted_at) select :inst, s.id, a.at from load_seed.stu s join (select g, max(at) at from load_seed.alert group by 1) a using (g);
-- Work handed in: 85 of 100, one in seventeen late, six of seven returned within ten days, one in twenty asked for again. Sixty to 180 words each.
create temp table work on commit drop as
  select load_seed.uid('work', p.rn::bigint * 100 + s.seat) id, p.rn, p.id post, p.teacher, s.id student, s.i, x.h, case when x.h % 17 = 0 then p.due + (x.h % 20 + 1) * interval '1 hour' else p.at + (3 + x.h % 140) * interval '1 hour' + (x.h % 3600) * interval '1 second' end as handed, x.h % 17 = 0 as late,
         p.due + (1 + x.h % 9) * interval '1 day' + s.seat * interval '2 minutes' as back, x.h / 1000 % 7 < 6 as returned, x.h / 7000 % 20 = 0 as again
    from load_seed.post p join load_seed.stu s using (g), lateral (select abs(hashint8extended(s.i, p.rn)) h) x where p.online and not p.withdrawn and x.h / 100000 % 100 < 85;
delete from work where handed >= timestamptz ':today';
update work set returned = false, again = false where not returned or back >= timestamptz ':today';
insert into learn_submissions (id, institution_id, post_id, student_id, attempt, body, handed_in_at, late, feedback, again, returned_at, returned_by)
  select w.id, :inst, post, student, 1, a.body, handed, late, case when returned and h % 5 > 0 then l.body end, again, case when returned then back end, case when returned then load_seed.uid('teacher', teacher)::text end
    from work w join load_seed.para a on a.k = 1 + w.h % 4000 join load_seed.line l on l.k = 1 + w.h % 20000 order by handed;
insert into learn_submissions (id, institution_id, post_id, student_id, attempt, body, handed_in_at, late, returned_at, returned_by)
  select load_seed.uid('work2', w.rn::bigint * 10000000 + i), :inst, post, student, 2, a.body, back + interval '2 days', true, case when back + interval '4 days' < timestamptz ':today' then back + interval '4 days' end, case when back + interval '4 days' < timestamptz ':today' then load_seed.uid('teacher', teacher)::text end
    from work w join load_seed.para a on a.k = 1 + w.h % 3999 where again and back + interval '2 days' < timestamptz ':today' order by back;
insert into load_seed.audit select returned_at, returned_by, 'learning', 'learning.returned', 'learn_submissions', id::text, 'work returned', jsonb_build_object('postId', post_id, 'again', again) from learn_submissions where returned_at is not null;
insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
  select :inst, student_id, 'learning', 'Work returned', 'A teacher returned your work. Open your homework list to see it.', '/m/learning/me', case when random() < 0.7 then least(returned_at + random() * interval '30 hours', timestamptz ':today') end, returned_at from learn_submissions where returned_at is not null order by returned_at;
insert into learn_extensions (institution_id, post_id, student_id, due_at, reason, granted_by, created_at)
  select :inst, p.id, s.id, p.due + interval '3 days', 'Was ill for a part of the week', load_seed.uid('teacher', p.teacher)::text, p.due - interval '1 day' from load_seed.post p join load_seed.stu s using (g) where p.online and not p.withdrawn and (s.i * 13 + p.rn) % 100 = 0 and p.due < timestamptz ':today' order by p.due;
update learn_submissions s set late = false from learn_extensions e where e.post_id = s.post_id and e.student_id = s.student_id and s.late and s.handed_in_at <= e.due_at;
insert into load_seed.audit select created_at, granted_by, 'learning', 'learning.extended', 'learn_posts', post_id::text, 'more time given', jsonb_build_object('studentId', student_id, 'dueAt', due_at) from learn_extensions;
insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
  select :inst, student_id, 'learning', 'More time', 'You have more time for a piece of homework. Open your homework list to see the new time.', '/m/learning/me', created_at + interval '1 hour', created_at from learn_extensions order by created_at;
create temp table tick on commit drop as
  select p.id, p.teacher, p.due + interval '16 hours' + p.g * interval '1 second' as at, s.id student, case when h % 100 < 85 then 'done' when h % 100 < 97 then 'not_done' else 'excused' end as state
    from load_seed.post p join load_seed.stu s using (g), lateral (select abs(hashint8extended(s.i, p.rn)) h) x where p.ticked and not p.withdrawn and p.due + interval '1 day' < timestamptz ':today';
insert into learn_ticks (institution_id, post_id, student_id, state, marked_by, marked_at) select :inst, id, student, state, load_seed.uid('teacher', teacher)::text, at from tick order by at;
create temp table saved on commit drop as select id, teacher, at, count(*) filter (where state = 'done') done, count(*) filter (where state = 'not_done') not_done, count(*) filter (where state = 'excused') excused from tick group by 1, 2, 3;
insert into load_seed.audit select at, load_seed.uid('teacher', teacher)::text, 'learning', 'learning.ticked', 'learn_posts', id::text, 'homework ticked', jsonb_build_object('done', done, 'not_done', not_done, 'excused', excused, 'cleared', 0) from saved;
-- Material: five units of two pages and a link.
create temp table unit on commit drop as
  select load_seed.uid('unit', (t * 1000000 + g * 10 + c)::bigint * 10 + u) id, t, g, c, u, teacher, off_id, d.d + time '08:10' + c * interval '1 minute' as at
    from (select t, g, c, id off_id, teacher from load_seed.off) o cross join generate_series(1, 5) u join load_seed.days d using (t) where d.n = 1 + (u - 1) * 17 + g % 7 and d.d < date ':today';
insert into learn_units (id, institution_id, space_id, title, position, created_at) select id, :inst, load_seed.uid('space', t * 1000000 + g * 10 + c), 'Unit ' || u, u, at from unit order by at;
insert into learn_items (id, institution_id, unit_id, kind, title, body, link_url, position, created_at, updated_at)
  select load_seed.uid('mat', ((t * 1000000 + g * 10 + c)::bigint * 10 + u) * 10 + j), :inst, unit.id, case when j = 3 then 'link' else 'page' end, left(l.body, 60), case when j = 3 then '' else a.body || ' ' || b.body end, case when j = 3 then 'https://notes.example.org/units/' || u || '/' || c end, j, at + j * interval '3 minutes', at + j * interval '3 minutes'
    from unit cross join generate_series(1, 3) j join load_seed.para a on a.k = 1 + (g * 31 + c * 7 + u * 3 + j) % 4000 join load_seed.para b on b.k = 1 + (g * 17 + c * 5 + u * 11 + j) % 4000 join load_seed.line l on l.k = 1 + (g * 311 + c * 77 + u * 31 + j) % 20000 order by at, unit.id, j;
insert into load_seed.audit select at, load_seed.uid('teacher', teacher)::text, 'learning', 'learning.material_added', 'learn_units', id::text, 'unit added', jsonb_build_object('target', 'class:' || off_id, 'title', 'Unit ' || u) from unit
  union all select i.created_at, load_seed.uid('teacher', u.teacher)::text, 'learning', 'learning.material_added', 'learn_items', i.id::text, i.kind || ' added', jsonb_build_object('unitId', i.unit_id, 'kind', i.kind) from learn_items i join unit u on u.id = i.unit_id;
insert into learn_reads (institution_id, item_id, user_id, revision, read_at)
  select * from (select :inst, load_seed.uid('mat', ((u.t * 1000000 + u.g * 10 + u.c)::bigint * 10 + u.u) * 10 + j), s.id, 1, u.at + (3 + x.h % 200) * interval '1 hour' as at from unit u cross join generate_series(1, 3) j join load_seed.stu s using (g), lateral (select abs(hashint8extended(s.i, (u.t * 1000 + u.g * 100 + u.c * 10 + u.u) * 10 + j)) h) x where x.h / 1000 % 4 = 0) y where at < timestamptz ':today' order by at;
-- Four staff trainings a year for everybody who signs in as staff.
create temp table training on commit drop as select * from (values (1, 'Prevention of sexual harassment at work', date '2026-02-02', 'self'), (2, 'Fire drill and first aid', date '2026-04-06', 'recorded'), (3, 'Handling personal data of students', date '2026-08-03', 'self'), (4, 'Conduct of examinations', date '2026-10-05', 'self')) v(k, title, d, finish);
insert into learn_spaces (id, institution_id, kind, title, created_by, created_at) select load_seed.uid('training', k), :inst, 'training', title, load_seed.uid('staff', 1)::text, d + time '10:00' from training;
insert into learn_trainings (space_id, institution_id, body, finish, days, created_at) select load_seed.uid('training', k), :inst, (select body from load_seed.para where para.k = training.k), finish, 30, d + time '10:00' from training;
insert into learn_training_groups (institution_id, training_id, kind, created_at) select :inst, load_seed.uid('training', k), 'all', d + time '10:05' from training;
insert into learn_enrolments (institution_id, training_id, user_id, person_name, assigned_on, due_on, assigned_by, completed_on, source, completed_revision, recorded_by, created_at)
  select :inst, load_seed.uid('training', k), u.id, u.name, d, d + 30, load_seed.uid('staff', 1)::text, c.day, case when c.day is not null then case finish when 'self' then 'self' else 'recorded' end end, case when c.day is not null then 1 end, case when c.day is not null and finish = 'recorded' then load_seed.uid('staff', 1)::text end, d + time '10:05'
    from training cross join users u, lateral (select case when hashtext(u.id || k) % 10 <> 0 then d + 1 + (hashtext(u.id) & 2147483647) % 28 end as day) c where u.institution_id = :inst and u.role in ('institution_admin','hod','faculty','accounts_staff','library_staff','hostel_staff') order by d, u.id;
insert into load_seed.audit select created_at, load_seed.uid('staff', 1)::text, 'learning', 'learning.training_added', 'learn_trainings', space_id::text, 'training added', jsonb_build_object('title', (select title from learn_spaces s where s.id = space_id), 'text', body, 'link', null, 'version', 1) from learn_trainings
  union all select g.created_at, load_seed.uid('staff', 1)::text, 'learning', 'learning.training_assigned', 'learn_trainings', training_id::text, 'training assigned', jsonb_build_object('group', 'all', 'count', (select count(*) from learn_enrolments e where e.training_id = g.training_id)) from learn_training_groups g
  union all select completed_on + time '15:00', coalesce(recorded_by, user_id), 'learning', 'learning.training_finished', 'learn_enrolments', id::text, 'training finished', jsonb_build_object('trainingId', training_id, 'version', 1) from learn_enrolments where completed_on is not null;
insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
  select :inst, user_id, 'learning', 'New training', 'You have a training to do. Open your training list to see it.', '/m/learning/training', created_at + interval '1 day', created_at from learn_enrolments order by created_at;
-- The keys that stop a form from being saved twice are kept for good.
insert into learn_idempotency_keys (institution_id, actor_id, operation, key, request_hash, result_id, created_at)
  select :inst, actor, op, gen_random_uuid()::text, encode(sha256(id::text::bytea), 'hex'), id, at from (
    select created_by actor, 'post' op, id, created_at at from learn_posts union all select student_id, 'hand-in', id, handed_in_at from learn_submissions union all select load_seed.uid('teacher', teacher)::text, 'ticks', id, at from saved
    union all select load_seed.uid('teacher', teacher)::text, 'unit', id, at from unit union all select load_seed.uid('teacher', u.teacher)::text, 'item', i.id, i.created_at from learn_items i join unit u on u.id = i.unit_id union all select created_by, 'training', id, created_at from learn_spaces where kind = 'training') x order by at;
