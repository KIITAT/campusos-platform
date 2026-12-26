-- Registration: every student registers for the six courses of the section in both semesters (12 rows a year, plus event and audit row each), one row per course as the
-- student's own page writes it. In four seats of forty a student also tries an elective of the next section, and drops it, withdraws or waits.
create temp table reg on commit drop as
  select load_seed.uid('reg', o.t * 1000000000::bigint + s.i * 10 + o.c) id, o.t, o.g, o.c, o.id off_id, s.id student, 'registered' as status, 'registered' as kind,
         (case o.t when 1 then timestamptz '2025-12-27 09:00' else timestamptz '2026-07-06 09:00' end) + ((s.i * 7) % 9) * interval '1 day' + ((s.i * 131) % 30000 + o.c * 11) * interval '1 second' as at,
         null::date as ended_on, 'registered for the course' as reason, o.g % 10 = 5 as fed
    from load_seed.off o join load_seed.stu s using (g)
  union all
  select load_seed.uid('regx', o.t * 1000000000::bigint + s.i * 10), o.t, o.g, o.c, o.id, s.id,
         case when o.g % 10 = 0 then (array['dropped','registered','waitlisted'])[s.seat] when s.seat <= 3 then 'dropped' else 'withdrawn' end,
         case when o.g % 10 = 0 and s.seat > 1 then 'waitlisted' else 'registered' end,
         (case o.t when 1 then timestamptz '2026-01-05 10:00' else timestamptz '2026-07-20 10:00' end) + s.seat * interval '1 hour',
         case when o.g % 10 = 0 and s.seat > 1 then null when s.seat <= 3 then (case o.t when 1 then date '2026-01-12' else date '2026-07-27' end) + s.seat else (case o.t when 1 then date '2026-02-20' else date '2026-09-04' end) end,
         case when o.g % 10 = 0 and s.seat > 1 then 'joined the waiting list' else 'registered for the course' end, false
    from load_seed.off o join load_seed.stu s on s.g = o.g % :sections + 1 and s.seat <= (case when o.g % 10 = 0 then 3 else 4 end) where o.c = 6 and o.g % 10 <> 5 and :sections > 1;
insert into enrollment_credit_limits (institution_id, program_id, term_kind, min_credits, max_credits, updated_by, updated_at) values (:inst, null, 'regular', 12, 28, load_seed.uid('staff', 1)::text, '2025-12-26 10:00');
insert into enrollment_fed_sections (institution_id, section_id, created_at) select :inst, id, timestamptz '2025-12-26 11:00' + g * interval '1 minute' from load_seed.sec where g % 10 = 5;
insert into load_seed.audit select created_at, load_seed.uid('staff', 1)::text, 'enrollment', 'section.fed', 'enrollment_fed_sections', section_id::text, 'section membership now follows registration', '{"added": 0}' from enrollment_fed_sections;
-- A limit on every elective: a few are full at 41, the others hold 60.
insert into enrollment_offering_limits (institution_id, offering_id, capacity, waitlist_capacity, created_at)
  select :inst, id, case when g % 10 = 0 then 41 else 60 end, case when g % 10 = 0 then 5 else 10 end, case t when 1 then timestamptz '2025-12-26 12:00' else timestamptz '2026-07-03 12:00' end + g * interval '20 seconds' from load_seed.off where c = 6 order by t, g;
insert into load_seed.audit select created_at, load_seed.uid('staff', 1)::text, 'enrollment', 'offering.limit_set', 'enrollment_offering_limits', offering_id::text, 'capacity ' || capacity || ', waiting list ' || waitlist_capacity,
         jsonb_build_object('capacity', capacity, 'waitlistCapacity', waitlist_capacity) from enrollment_offering_limits;
-- The place that a dropped student leaves goes to the first in the waiting list, on that day.
insert into enrollment_registrations (id, institution_id, student_id, offering_id, term_id, status, credits, registered_at, ended_on, created_at)
  select id, :inst, student, off_id, load_seed.uid('term', t), status::enrollment_status, 3 + c % 2, case when status = 'registered' and kind = 'waitlisted' then case t when 1 then timestamptz '2026-01-13 11:00' else timestamptz '2026-07-28 11:00' end else at end, ended_on, at from reg order by reg.at;
insert into enrollment_registration_events (institution_id, registration_id, kind, effective_on, reason, actor_id, created_at)
  select :inst, id, kind::enrollment_event_kind, at::date, reason, student, at from reg
  union all select :inst, id, status::enrollment_event_kind, ended_on, case status when 'dropped' then 'timetable clash' else 'medical' end, student, ended_on + time '11:00' from reg where ended_on is not null
  union all select :inst, id, 'promoted', case t when 1 then date '2026-01-13' else date '2026-07-28' end, 'a place came free', student, case t when 1 then timestamptz '2026-01-13 11:00' else timestamptz '2026-07-28 11:00' end from reg where status = 'registered' and kind = 'waitlisted'
  order by 7;
insert into load_seed.audit
  select e.created_at, case when e.kind = 'promoted' then r.student_id else e.actor_id end, 'enrollment', 'registration.' || e.kind, 'enrollment_registrations', r.id::text, e.reason,
         jsonb_build_object('studentId', r.student_id, 'offeringId', r.offering_id) || case when e.kind in ('dropped','withdrawn') then jsonb_build_object('effectiveOn', e.effective_on, 'leftSection', false) when e.kind = 'promoted' then '{"joinedSection": false}' else jsonb_build_object('effectiveOn', e.effective_on, 'joinedSection', g.fed) end
    from enrollment_registration_events e join enrollment_registrations r on r.id = e.registration_id join reg g on g.id = r.id;
