-- Two quizzes of ten questions per course and semester (a common share of internal marks), forty students a class, about 92 of 100 take each: 12 x 2 x 0.92 x 10 answers = some 220 answers per student and year.
insert into quiz_questions (id, institution_id, course_id, kind, prompt, choices, accepted_answers, numeric_answer, tolerance, partial_credit, points, topic, explanation, created_by, created_at)
  select load_seed.uid('question', x.rn * 100 + q), :inst, x.course_id, k.kind::quiz_question_kind, left(l.body, 40 + q * 3),
         case k.kind when 'true_false' then jsonb_build_array(jsonb_build_object('id', 'true', 'label', 'True', 'correct', q % 20 = 5), jsonb_build_object('id', 'false', 'label', 'False', 'correct', q % 20 <> 5))
           when 'short' then '[]' when 'numeric' then '[]'
           else (select jsonb_agg(jsonb_build_object('id', chr(96 + j), 'label', left(o.body, 24 + (q * j) % 20), 'correct', case when k.kind = 'multiple' then j in (1, 2, 4) else j = 1 + q % 4 end) order by j) from generate_series(1, 4) j join load_seed.line o on o.k = 1 + (x.rn * 613 + q * 71 + j * 17) % 20000) end,
         case when k.kind = 'short' then array[(select w from load_seed.vocab v where v.k = 1 + (x.rn * 31 + q) % 1000)] else '{}' end, case when k.kind = 'numeric' then q * 3 + 0.5 end, case when k.kind = 'numeric' then 0.1 else 0 end,
         k.kind = 'multiple', case when k.kind = 'multiple' then 2 else 1 end, 'Unit ' || 1 + q % 5, case when q % 3 = 0 then left(e.body, 160) end, load_seed.uid('teacher', x.teacher)::text, timestamptz '2025-12-28 10:00' + x.rn * interval '40 seconds' + q * interval '1 second'
    from (select course_id, min(teacher) teacher, row_number() over (order by course_id) rn from load_seed.off group by 1) x, generate_series(0, 29) q,
         lateral (select (array['single','single','single','single','multiple','true_false','single','short','numeric','single'])[1 + q % 10] as kind) k,
         load_seed.line l, load_seed.line e where l.k = 1 + (x.rn * 7919 + q * 101) % 20000 and e.k = 1 + (x.rn * 389 + q * 211) % 20000 order by x.rn, q;
create temp table quiz on commit drop as
  select o.t, o.g, o.c, o.teacher, z, load_seed.uid('quiz', (o.t * 1000000 + o.g * 10 + o.c) * 10 + z) id, (o.t * 1000000 + o.g * 10 + o.c)::bigint * 10 + z as qk, o.id off_id, o.course_id,
         d.d + time '09:00' as opens, d.d + 3 + time '21:00' as closes, (o.g * 13 + o.c * 7 + z * 11) % 30 as q0
    from load_seed.off o, generate_series(1, 2) z join lateral (select 1) one on true join load_seed.days d on true where d.t = o.t and d.n = 25 + (z - 1) * 38 + (o.g * 3 + o.c * 5) % 16 and d.d + 4 < date ':today';
insert into quiz_quizzes (id, institution_id, offering_id, title, instructions, opens_at, closes_at, time_zone, time_limit_minutes, attempts_allowed, reveal, shuffle, created_by, created_at, docstatus, submitted_at, submitted_by)
  select id, :inst, off_id, 'Quiz ' || z || ': units ' || z * 2 - 1 || ' and ' || z * 2, case when g % 3 > 0 then 'Twenty minutes. One attempt. Answers are shown after the quiz closes.' end, opens, closes, 'Asia/Kolkata', 20, 1, 'after_close', true,
         load_seed.uid('teacher', teacher)::text, opens - interval '3 days', 'submitted', opens - interval '2 days', load_seed.uid('teacher', teacher)::text from quiz order by opens;
insert into load_seed.audit select submitted_at, submitted_by, 'quizzes', 'quizzes.submitted', 'quiz_quizzes', id::text, 'submitted', null::jsonb from quiz_quizzes;
create temp table item on commit drop as
  select q.id quiz, q.qk, p as pos, load_seed.uid('qitem', q.qk * 100 + p) id, u.id question, u.kind, u.points, u.numeric_answer, u.accepted_answers, u.created_at, (array(select ch.v ->> 'id' from jsonb_array_elements(u.choices) ch(v) where (ch.v ->> 'correct')::boolean)) as keys, q.opens
    from quiz q join (select course_id, row_number() over (order by course_id) rn from load_seed.off group by 1) x using (course_id), generate_series(0, 9) p, quiz_questions u where u.id = load_seed.uid('question', x.rn * 100 + (q.q0 + p) % 30);
insert into quiz_items (id, institution_id, quiz_id, question_id, position, points) select id, :inst, quiz, question, pos + 1, points from item order by opens, qk, pos;
create index on item (qk);
analyze item;
analyze quiz;
create temp table att on commit drop as
  select load_seed.uid('attempt', q.qk * 100 + s.seat) id, q.qk, q.id quiz, s.i, s.id student, q.g, q.t, q.teacher,
         q.opens + ((s.i * 7919 + q.qk * 31) % 290000) * interval '1 second' as started, (300 + (s.i * 97 + q.qk * 7) % 880) as took, (s.i + q.qk) % 53 = 0 as timed_out, 45 + (s.i * 37) % 50 as skill
    from quiz q join load_seed.stu s using (g) where (s.i * 11 + q.qk * 17) % 100 < 92;
-- What each student answered; a question left blank has no row, nor a mark.
create temp table ans on commit drop as
  select a.id attempt, a.started, a.took, i.id item, i.pos, i.kind, i.points, i.keys, i.numeric_answer, i.accepted_answers, h % 100 < a.skill as ok, h / 100 % 4 as pick, h / 1000 % 25 = 0 as blank
    from att a join item i using (qk), lateral (select abs(hashint8extended(a.i * 100003 + i.pos, a.qk)) h) x;
analyze att;
analyze ans;
insert into quiz_attempts (id, institution_id, quiz_id, student_id, number, started_at, deadline, item_order, submitted_at, auto_submitted, score, max_score)
  select a.id, :inst, a.quiz, a.student, 1, a.started, a.started + interval '20 minutes', i.o, a.started + case when a.timed_out then interval '21 minutes' else (a.took + 5) * interval '1 second' end, a.timed_out,
         greatest(0, s.score), i.m from att a join (select qk, sum(points) m from item group by 1) m using (qk) join (select attempt, coalesce(sum(points) filter (where ok and not blank), 0) score, count(*) n from ans group by 1) s on s.attempt = a.id,
         lateral (select array_agg(id order by hashint8extended(pos, a.i)) o, m.m from item where item.qk = a.qk) i order by a.started;
insert into quiz_responses (institution_id, attempt_id, item_id, answer, answered_at, correct, awarded)
  select :inst, attempt, item, case kind when 'numeric' then to_jsonb(case when ok then numeric_answer else numeric_answer + 1 + pick end) when 'short' then to_jsonb(case when ok then accepted_answers[1] else left(md5(attempt::text), 4 + pick::int) end)
           when 'multiple' then case when ok then '["a", "b", "d"]'::jsonb else '["a", "c"]' end when 'true_false' then to_jsonb(case when ok then keys[1] when keys[1] = 'true' then 'false' else 'true' end)
           else to_jsonb(case when ok then keys[1] else chr((97 + (ascii(keys[1]) - 96 + pick % 3) % 4)::int) end) end,
         started + (took * (pos + 1) / 10) * interval '1 second', ok, case when ok then points else 0 end from ans where not blank order by started, attempt, pos;
-- The accessibility office gives some students ten minutes more; a teacher corrects a mark now and then.
insert into quiz_extensions (institution_id, quiz_id, student_id, extra_minutes, reason, granted_by, created_at)
  select :inst, q.id, s.id, 10, 'extra time for a documented learning difficulty, per the accessibility office', load_seed.uid('teacher', q.teacher)::text, q.opens - interval '1 day' from quiz q join load_seed.stu s using (g) where (s.i * 7) % 100 = 3 order by q.opens;
update quiz_attempts a set deadline = started_at + interval '30 minutes' from quiz_extensions e where e.quiz_id = a.quiz_id and e.student_id = a.student_id;
insert into load_seed.audit select created_at, granted_by, 'quizzes', 'quizzes.extension_granted', 'quiz_quizzes', quiz_id::text, reason, jsonb_build_object('closesAt', null, 'studentId', student_id, 'extraMinutes', extra_minutes) from quiz_extensions;
create temp table fix on commit drop as
  select r.id, r.attempt_id, i.points, a.submitted_at + interval '3 days' as at, q.teacher from quiz_responses r join quiz_attempts a on a.id = r.attempt_id join item i on i.id = r.item_id join quiz q on q.id = a.quiz_id
   where i.kind = 'short' and not r.correct and (hashtext(r.id::text) & 2147483647) % 100 < 3 and a.submitted_at + interval '3 days' < timestamptz ':today';
update quiz_responses r set correct = true, awarded = f.points, overridden_by = load_seed.uid('teacher', f.teacher)::text, overridden_at = f.at, override_reason = 'The wording differs from the key but the answer is right' from fix f where f.id = r.id;
update quiz_attempts a set score = a.score + f.p from (select attempt_id, sum(points) p from fix group by 1) f where f.attempt_id = a.id;
insert into load_seed.audit select at, load_seed.uid('teacher', teacher)::text, 'quizzes', 'quizzes.mark_overridden', 'quiz_attempts', attempt_id::text, 'The wording differs from the key but the answer is right', jsonb_build_object('responseId', id, 'from', 0, 'to', points) from fix;
-- The job runs every five minutes; what has succeeded is kept for seven days.
insert into background_jobs (institution_id, actor_id, kind, dedupe_key, payload, result, status, attempts, run_after, created_at, completed_at)
  select :inst, load_seed.uid('staff', 1)::text, 'quizzes.finalise-expired', 'quizzes.finalise-expired:m' || floor(extract(epoch from at) / 300)::bigint, '{}', '{"finalised": 0}', 'succeeded', 1, at, at, at + interval '2 seconds' from generate_series(timestamptz ':today' - interval '6 days', timestamptz ':today' - interval '5 minutes', interval '5 minutes') g(at);
