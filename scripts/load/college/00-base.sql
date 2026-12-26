-- Ids look like version 4 uuids: the product's API refuses others.
-- The college: people, academic structure, two semesters, their timetable. Every name and number is made up.
-- Tokens in :braces are replaced by college.ts. :n = students, :sections = :n / 40, :teachers, :staff, :parents, :alumni.
create schema if not exists load_seed;
create or replace function load_seed.uid(kind text, i bigint) returns uuid language sql immutable parallel safe as $$ select overlay(overlay(md5(kind || ':' || i) placing '4' from 13) placing '8' from 17)::uuid $$;
create or replace function load_seed.person(i bigint) returns text language sql immutable parallel safe as $$
  select (array['Aarav','Aditi','Akash','Ananya','Arjun','Bhavna','Chetan','Deepa','Dev','Divya','Farhan','Gauri','Harsh','Isha','Ishaan','Jaya','Karan','Kavya','Lakshmi','Manish','Meera','Mohit','Nandini','Neha','Nikhil','Pooja','Pranav','Priya','Rahul','Rhea','Riya','Rohan','Sahil','Sana','Shreya','Siddharth','Sneha','Tanvi','Varun','Vikram'])[1 + (i * 7) % 40]
    || ' ' || (array['Agarwal','Banerjee','Bose','Chauhan','Das','Desai','Dubey','Fernandes','Ghosh','Gupta','Iyer','Jain','Joshi','Kapoor','Khan','Kulkarni','Kumar','Mehta','Menon','Mishra','Mukherjee','Nair','Patel','Patil','Pillai','Rao','Reddy','Roy','Saxena','Sen','Sharma','Shetty','Singh','Sinha','Thomas','Tiwari','Tripathi','Varma','Verma','Yadav'])[1 + (i / 40 + i * 3) % 40] $$;
create or replace function load_seed.acc(code text) returns uuid language sql immutable parallel safe as $$ select overlay(overlay(md5('acc:' || code) placing '4' from 13) placing '8' from 17)::uuid $$;
-- Module files leave their audit rows, sensitive reads and journal entries' lines to 90-finish.sql, which seals them in time order as the product's triggers would.
create unlogged table load_seed.audit (at timestamptz not null, actor text, module text not null, action text not null, entity text not null, entity_id text not null, reason text not null, detail jsonb);
create unlogged table load_seed.reads (at timestamptz not null, reader text, subject text, module text not null, kind text not null, entity text not null, entity_id text not null, purpose text not null);
-- Teaching days: 90 a semester, Monday to Saturday, the holidays spread evenly; the second semester is taught up to today.
create table load_seed.days as
  select t, row_number() over (partition by t order by d)::int as n, d
    from (values (1, date '2026-01-05', date '2026-05-16'), (2, date '2026-07-20', date ':today')) s(t, a, b),
         lateral (select g::date d, row_number() over (order by g) k, count(*) over () cnt from generate_series(a, b, interval '1 day') g where extract(isodow from g) < 7) x
   where k * 90 / cnt <> (k - 1) * 90 / cnt;

insert into institutions (id, slug, name, allowed_email_domains) values (:inst, ':slug', 'Load test college', '{}');
insert into institution_profile (institution_id) values (:inst) on conflict do nothing;
insert into users (id, institution_id, name, email, role, date_of_birth, "emailVerified", consented_at, consent_version, created_at)
  select load_seed.uid('student', i)::text, :inst, load_seed.person(i), 's' || lpad(i::text, 6, '0') || '@:slug.invalid', 'student',
         date '2005-01-01' + ((i * 37) % 1400)::int, timestamp '2025-08-01', timestamptz '2025-08-01', '2026-01', '2025-08-01'::timestamptz + i * interval '1 second' from generate_series(1, :n) i
  union all select load_seed.uid('teacher', i)::text, :inst, load_seed.person(i + 700001), 't' || lpad(i::text, 5, '0') || '@:slug.invalid', (case when i <= 40 then 'hod' else 'faculty' end)::role,
         date '1970-01-01' + ((i * 53) % 9000)::int, '2025-08-01', '2025-08-01', '2026-01', '2025-07-01' from generate_series(1, :teachers) i
  union all select load_seed.uid('staff', i)::text, :inst, load_seed.person(i + 800001), 'o' || lpad(i::text, 5, '0') || '@:slug.invalid',
         (case when i <= 4 then 'institution_admin' when i <= 34 then 'accounts_staff' when i <= 64 then 'library_staff' when i <= 124 then 'hostel_staff' else 'pending' end)::role,
         date '1970-01-01' + ((i * 59) % 9000)::int, '2025-08-01', '2025-08-01', '2026-01', '2025-07-01' from generate_series(1, :staff) i
  union all select load_seed.uid('parent', i)::text, :inst, load_seed.person(i + 900001), 'p' || lpad(i::text, 6, '0') || '@:slug.invalid', 'parent',
         null::date, '2025-08-01', '2025-08-01', '2026-01', '2025-08-01'::timestamptz + i * interval '1 second' from generate_series(1, :parents) i;
insert into accounts ("userId", type, provider, "providerAccountId", access_token, expires_at, token_type, scope, id_token)
  select id, 'oidc', 'google', (100000000000000000000 + row_number() over (order by id))::text, md5(id) || md5(id || 'a') || md5(id || 'b') || md5(id || 'c'), 1798000000, 'bearer',
         'https://www.googleapis.com/auth/userinfo.profile openid https://www.googleapis.com/auth/userinfo.email', (select string_agg(md5(id || k), '') from generate_series(1, 34) k)
    from users where institution_id = :inst and role <> 'pending';
insert into institution_modules (institution_id, module_id, enabled, enabled_at) select :inst, module_id, true, now() from installed_plugins where ':modules' = 'all' or module_id = any (string_to_array(':modules', ','));

insert into academic_departments (id, institution_id, code, name, hod_user_id)
  select load_seed.uid('dept', d), :inst, 'D' || lpad(d::text, 2, '0'), 'Department of subject area ' || d, load_seed.uid('teacher', d)::text from generate_series(1, :depts) d;
insert into academic_programs (id, institution_id, department_id, code, name, level, duration_terms)
  select load_seed.uid('prog', p), :inst, load_seed.uid('dept', 1 + (p - 1) % :depts), 'P' || lpad(p::text, 2, '0'), 'Bachelor programme ' || p, 'undergraduate', 8 from generate_series(1, :progs) p;
insert into academic_curricula (id, institution_id, program_id, catalog_year, total_credits) select load_seed.uid('curr', p), :inst, load_seed.uid('prog', p), 2023, 160 from generate_series(1, :progs) p;
insert into academic_requirements (id, institution_id, curriculum_id, code, title, kind, min_credits)
  select load_seed.uid('req', p * 10 + k), :inst, load_seed.uid('curr', p), (array['CORE','ELEC','OPEN'])[k], (array['Core courses','Department electives','Open electives'])[k], (array['core','elective','open'])[k]::academic_requirement_kind, (array[110, 35, 15])[k]
    from generate_series(1, :progs) p, generate_series(1, 3) k;
-- Eight semesters of six courses per programme.
insert into academic_courses (id, institution_id, department_id, code, title, credits)
  select load_seed.uid('course', p * 100 + s * 10 + c), :inst, load_seed.uid('dept', 1 + (p - 1) % :depts), 'P' || lpad(p::text, 2, '0') || s || '0' || c, 'Course ' || c || ' of semester ' || s || ' in programme ' || p, 3 + c % 2
    from generate_series(1, :progs) p, generate_series(1, 8) s, generate_series(1, 6) c;
insert into academic_requirement_courses (institution_id, requirement_id, course_id)
  select :inst, load_seed.uid('req', p * 10 + (case when c <= 4 then 1 when c = 5 then 2 else 3 end)), load_seed.uid('course', p * 100 + s * 10 + c) from generate_series(1, :progs) p, generate_series(1, 8) s, generate_series(1, 6) c;
insert into academic_prerequisites (institution_id, course_id, requires_course_id)
  select :inst, load_seed.uid('course', p * 100 + s * 10 + 1), load_seed.uid('course', p * 100 + (s - 1) * 10 + 1) from generate_series(1, :progs) p, generate_series(2, 8) s;
insert into academic_course_equivalences (institution_id, course_id, equivalent_course_id) select :inst, load_seed.uid('course', p * 100 + 16), load_seed.uid('course', (p % :progs + 1) * 100 + 16) from generate_series(1, :progs) p where :progs > 1;
insert into academic_gpa_policies (institution_id, effective_from, failed_credits, repeats) values (:inst, '2020-07-01', 'zero', 'best');
insert into academic_rooms (id, institution_id, code, building, capacity) select load_seed.uid('room', r), :inst, 'R' || lpad(r::text, 3, '0'), 'Block ' || chr(65 + (r / 40) % 26), 60 from generate_series(1, :sections) r;
insert into academic_terms (id, institution_id, code, name, starts_on, ends_on, is_current, kind) values
  (load_seed.uid('term', 1), :inst, '2025-26-EVEN', 'Even semester 2025-26', '2026-01-05', '2026-06-30', false, 'regular'),
  (load_seed.uid('term', 2), :inst, '2026-27-ODD', 'Odd semester 2026-27', '2026-07-20', '2027-01-31', true, 'regular');
-- Section g: year 1 to 4 = 1 + g % 4, programme = 1 + (g / 4) % :progs, forty students each.
create table load_seed.sec as select g, load_seed.uid('sec', g) id, 1 + g % 4 as yr, 1 + (g / 4) % :progs as p, 2026 - g % 4 as admitted from generate_series(1, :sections) g;
insert into academic_sections (id, institution_id, program_id, label, admission_year, class_teacher_id)
  select id, :inst, load_seed.uid('prog', p), chr(65 + (row_number() over (partition by p, admitted order by g))::int - 1), admitted, load_seed.uid('teacher', 1 + (g * 2) % :teachers)::text from load_seed.sec;
create table load_seed.stu as select i, load_seed.uid('student', i)::text id, 1 + (i - 1) / 40 as g, 1 + (i - 1) % 40 as seat from generate_series(1, :n) i;
create index on load_seed.stu (g);
insert into academic_section_members (institution_id, section_id, user_id, created_at) select :inst, load_seed.uid('sec', g), id, '2025-08-01' from load_seed.stu;
insert into guardian_consents (institution_id, student_id, purpose, decision, basis, notice_version, recorded_at)
  select :inst, id, p, 'given', 'student', '2026-01', timestamptz '2025-08-15' from load_seed.stu, unnest(array['privacy_notice','apaar']) p;
insert into academic_student_profiles (student_id, institution_id, roll_no, registration_no, phone, address_line, city, state, postal_code, emergency_contact, apaar_id, category)
  select id, :inst, '23' || lpad(i::text, 6, '0'), 'REG2023' || lpad(i::text, 7, '0'), '+91 90000 ' || lpad((i % 100000)::text, 5, '0'), (i % 400 + 1) || ', Example Street, Ward ' || i % 60, 'Sampleton', 'Example State', '700' || lpad((i % 100)::text, 3, '0'), '+91 90001 ' || lpad((i % 100000)::text, 5, '0'),
         lpad((100000000000 + i * 7919)::text, 12, '0'), (array['general','obc','sc','st','ews'])[1 + i % 5] from load_seed.stu;
insert into academic_student_programs (id, institution_id, student_id, program_id, curriculum_id, declared_on)
  select load_seed.uid('sprog', s.i), :inst, s.id, load_seed.uid('prog', c.p), load_seed.uid('curr', c.p), '2025-08-01' from load_seed.stu s join load_seed.sec c using (g);
-- Semester t of 1, 2: six offerings per section. Odd semester = 2 * year - 1, the even one before it = 2 * year - 2 (a first year repeats 2).
create table load_seed.off as
  select t, g, c, load_seed.uid('off', t * 1000000 + g * 10 + c) id, load_seed.uid('course', p * 100 + (case when t = 2 then 2 * yr - 1 else greatest(2 * yr - 2, 2) end) * 10 + c) course_id,
         1 + ((c - 1) * :sections + g - 1) % :teachers as teacher from load_seed.sec, generate_series(1, 2) t, generate_series(1, 6) c;
insert into academic_offerings (id, institution_id, term_id, course_id, section_id, faculty_user_id) select id, :inst, load_seed.uid('term', t), course_id, load_seed.uid('sec', g), load_seed.uid('teacher', teacher)::text from load_seed.off;
-- Five lessons a day, six days: 30 a week, each course five times. Room = the section's own.
create table load_seed.slot as
  select o.t, o.g, o.c, dow, per, load_seed.uid('slot', o.t * 100000000 + o.g * 1000 + dow * 10 + per) id, o.id off_id, o.teacher from load_seed.off o, generate_series(1, 6) dow, generate_series(1, 5) per where 1 + (dow * 5 + per) % 6 = o.c;
insert into academic_slots (id, institution_id, offering_id, room_id, day_of_week, starts_at, ends_at, term_dates)
  select id, :inst, off_id, load_seed.uid('room', g), dow, time '09:00' + (per - 1) * interval '70 minutes', time '10:00' + (per - 1) * interval '70 minutes',
         case t when 1 then daterange('2026-01-05', '2026-06-30', '[]') else daterange('2026-07-20', '2027-01-31', '[]') end from load_seed.slot;
insert into academic_course_completions (institution_id, student_id, course_id, term_id, credits, grade_points, grade_label, passed, recorded_by, created_at)
  select :inst, s.id, o.course_id, load_seed.uid('term', 1), 3 + o.c % 2, 5 + (s.i * 7 + o.c * 3) % 6, (array['C','B','B+','A','A+','O'])[1 + (s.i * 7 + o.c * 3) % 6], true, load_seed.uid('staff', 1)::text, '2026-06-20'
    from load_seed.stu s join load_seed.off o on o.g = s.g and o.t = 1;
-- About one class in forty is cancelled, moved or taken by a substitute.
insert into academic_class_changes (institution_id, slot_id, on_date, kind, substitute_id, reason, created_by, created_at)
  select :inst, s.id, d.d, (case when s.g % 2 = 0 then 'cancelled' else 'substitute' end)::academic_class_change_kind, case when s.g % 2 = 1 then load_seed.uid('teacher', 1 + (s.teacher + 17) % :teachers)::text end, 'Teacher on duty elsewhere', load_seed.uid('teacher', s.teacher)::text, d.d
    from load_seed.slot s join load_seed.days d on d.t = s.t and extract(isodow from d.d) = s.dow where (s.g * 31 + d.n * 7 + s.per) % 40 = 0;
-- Three parents for two students: everybody has one link, every second student two.
insert into parent_links (institution_id, parent_id, student_id, relation, verified_at, verified_by, adult_confirmed_at, created_at)
  select :inst, load_seed.uid('parent', k)::text, load_seed.uid('student', case when k <= :n then k else (k - :n) * 2 end)::text, case when k <= :n then 'mother' else 'father' end, '2025-08-10', load_seed.uid('staff', 1)::text,
         case when k % 10 < 7 then timestamptz '2025-08-12' end, '2025-08-10' from generate_series(1, :parents) k where k <= :n or (k - :n) * 2 <= :n;
-- One browser session per person that signs in on a busy day; second factor already passed.
insert into sessions ("sessionToken", "userId", expires, mfa_verified_at) select 'load-' || split_part(email, '@', 1), id, now() + interval '30 days', now() from users where institution_id = :inst and role <> 'pending';
