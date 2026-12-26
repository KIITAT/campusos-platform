-- Transport: one student in four comes by college bus, 50 riders to a route of ten stops (100 buses at 20,000); seats are given for a year, one in twelve changes route.
create table load_seed.bus as select r, load_seed.uid('busroute', r) id, (8 + r % 7) * 100000 as fee from generate_series(1, greatest(2, :n / 200)) r;
insert into transport_vehicles (id, institution_id, registration, capacity) select load_seed.uid('bus', r), :inst, 'WB' || lpad((r % 90 + 10)::text, 2, '0') || 'AB' || lpad((1000 + r * 13)::text, 4, '0'), 60 from load_seed.bus;
insert into transport_routes (id, institution_id, name, vehicle_id, term_fee_paise) select id, :inst, 'Route ' || r || ': ' || (array['Lake Town','Station Road','North Market','River Side','Old Fort','New Colony','Airport Road','Mill Gate'])[1 + r % 8], load_seed.uid('bus', r), fee from load_seed.bus;
insert into transport_stops (id, institution_id, route_id, name, position) select load_seed.uid('busstop', r * 100 + p), :inst, id, (array['Temple corner','Bank crossing','Post office','Water tank','Cinema hall','School gate','Petrol pump','Vegetable market','Hospital gate','Main gate'])[p], p from load_seed.bus, generate_series(1, 10) p;
-- Last year's seats ended in June; this year's began in July.
insert into transport_assignments (id, institution_id, route_id, stop_id, student_id, status, release_reason, created_at, released_at)
  select load_seed.uid('busseat', s.i * 10 + k), :inst, load_seed.uid('busroute', r), load_seed.uid('busstop', r * 100 + 1 + s.i % 10), s.id, case when until is null then 'active' else 'released' end, case when until is not null then case k when 1 then 'End of the academic year' else 'Moved to another part of the town' end end, since, until
    from load_seed.stu s, generate_series(1, 3) k, lateral (select 1 + ((s.i / 4 + k / 3) % greatest(2, :n / 200))::int r, s.i % 48 = 0 as moves) x,
         lateral (select case k when 1 then timestamptz '2026-01-05 10:00' when 2 then timestamptz '2026-07-06 10:00' else timestamptz '2026-09-01 11:00' + s.i % 80 * interval '1 day' end + s.i * interval '2 seconds' since, case when k = 1 then timestamptz '2026-06-30 15:00' + s.i * interval '1 second' when k = 2 and moves then timestamptz '2026-09-01 10:55' + s.i % 80 * interval '1 day' + s.i * interval '2 seconds' end until) y
   where s.i % 4 = 0 and (k < 3 or moves) order by since;
insert into load_seed.audit
  select '2026-01-02', load_seed.uid('staff', 1)::text, 'transport', a, 'transport', i, w, null::jsonb from (select 'vehicle.created' a, id::text i, 'Vehicle registered for campus transport' w from transport_vehicles union all select 'route.created', id::text, 'Transport route created' from transport_routes union all select 'stop.created', id::text, 'Stop added to route' from transport_stops
    union all select 'route.fee_set', id::text, 'Fee decided by the transport committee' from transport_routes) x
  union all select created_at, load_seed.uid('staff', 2)::text, 'transport', 'student.assigned', 'transport', id::text, 'Student allocated a transport seat', null from transport_assignments
  union all select released_at, load_seed.uid('staff', 2)::text, 'transport', 'student.released', 'transport', id::text, release_reason, null from transport_assignments where released_at is not null;
drop table load_seed.bus;
