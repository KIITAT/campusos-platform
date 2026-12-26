-- The guardians of the class get the homework alert too: about one and a half messages for each of the student's.
insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
  select :inst, l.parent_id, 'learning', 'New homework for your child', 'New homework is posted for ' || u.name || '. Open the child''s page to see it.', '/m/parents?studentId=' || s.id, case when random() < 0.5 then least(a.at + random() * interval '20 hours', timestamptz ':today') end, a.at
    from load_seed.alert a join load_seed.stu s using (g) join parent_links l on l.student_id = s.id and l.verified_at is not null and l.adult_confirmed_at is not null join users u on u.id = s.id order by a.at;
