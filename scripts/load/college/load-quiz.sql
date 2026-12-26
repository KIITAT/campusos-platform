-- One open quiz for each of the first fifty classes (2,000 students), for the quiz scene of load.js. Run it again before every run: it takes the earlier attempts away.
\set ON_ERROR_STOP on
\set QUIET on
begin;
set local session_replication_role = replica;
create temp table old on commit drop as select id from quiz_quizzes where title like 'LOAD %';
delete from quiz_responses where attempt_id in (select a.id from quiz_attempts a join old on old.id = a.quiz_id);
delete from quiz_attempts where quiz_id in (select id from old);
delete from quiz_items where quiz_id in (select id from old);
delete from quiz_quizzes where id in (select id from old);
insert into quiz_quizzes (id, institution_id, offering_id, title, opens_at, closes_at, time_zone, time_limit_minutes, attempts_allowed, reveal, shuffle, created_by, created_at, docstatus, submitted_at, submitted_by)
  select load_seed.uid('loadquiz', o.g), i.id, o.id, 'LOAD ' || lpad(o.g::text, 3, '0'), now() - interval '1 hour', now() + interval '8 hours', 'Asia/Kolkata', 60, 1, 'after_close', true,
         load_seed.uid('teacher', o.teacher)::text, now() - interval '1 day', 'submitted', now() - interval '1 day', load_seed.uid('teacher', o.teacher)::text
    from load_seed.off o, institutions i where i.id = load_seed.uid('college', 1) and o.t = 2 and o.c = 1 and o.g <= 50;
insert into quiz_items (institution_id, quiz_id, question_id, position, points)
  select q.institution_id, q.id, u.id, u.n, u.points from quiz_quizzes q join academic_offerings o on o.id = q.offering_id,
         lateral (select id, points, row_number() over (order by id) n from quiz_questions where course_id = o.course_id limit 10) u where q.title like 'LOAD %';
commit;
