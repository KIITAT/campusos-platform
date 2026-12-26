-- What the load script needs to know, as one line of JSON: psql -At -f load-data.sql > data.json. It also makes the sessions fresh: they end 12 hours after they began.
\set QUIET on
update sessions set created_at = now(), expires = now() + interval '30 days', mfa_verified_at = now() where "sessionToken" like 'load-%';
truncate rate_limit_counters;
with today as (select (now() at time zone 'Asia/Kolkata')::date d, case when extract(isodow from now() at time zone 'Asia/Kolkata') = 7 then 1 else extract(isodow from now() at time zone 'Asia/Kolkata') end dow)
select json_build_object(
  'inst', load_seed.uid('college', 1), 'term', load_seed.uid('term', 2), 'key', (select private_jwk from load_seed.device_key), 'today', (select d from today),
  'receivable', load_seed.acc('1100'), 'n', (select count(*) from load_seed.stu), 'teachers', (select count(*) from users where role in ('faculty', 'hod')), 'parents', (select count(*) from users where role = 'parent'),
  'ids', (select json_agg(id order by i) from load_seed.stu), 'devices', (select json_agg(load_seed.uid('device', i * 2) order by i) from load_seed.stu),
  'children', (select json_agg(child order by k) from (select k, (select student_id from parent_links where parent_id = load_seed.uid('parent', k)::text limit 1) child from generate_series(1, (select count(*) from users where role = 'parent')) k) x),
  'lessons', (select json_agg(json_build_array(s.id, s.teacher, s.g, s.off_id) order by s.per, s.g) from load_seed.slot s, today where s.t = 2 and s.dow = today.dow
              and not exists (select 1 from academic_class_changes c where c.slot_id = s.id and c.on_date = today.d) and not exists (select 1 from attendance_sessions a where a.slot_id = s.id and a.closed_at is null)),
  'invoices', (select json_agg(id) from (select id from fee_invoices order by id limit 200) x),
  'quizzes', coalesce((select json_agg(q.id order by q.title) from quiz_quizzes q where q.title like 'LOAD %'), '[]'));
