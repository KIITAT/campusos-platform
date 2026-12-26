-- Staff chat: about three messages per member of staff and working day, a million a year at 20,000 students. Four in five are between two people, in short bursts; the rest in the channel of a department, of all staff
-- and in groups. One class teacher in ten students' case writes with a parent. Messages older than the 365 days of the setting are gone.
insert into chat_settings (institution_id, retention_days, updated_at, updated_by) values (:inst, 365, '2025-12-27 10:00', load_seed.uid('staff', 1)::text);
create temp table person on commit drop as
  select row_number() over (order by kind desc, k)::int as n, * from (select 'teacher' kind, k, load_seed.uid('teacher', k)::text id, 1 + (k - 1) % :depts as dept from generate_series(1, :teachers) k union all select 'staff', k, load_seed.uid('staff', k)::text, 0 from generate_series(1, 124) k) x;
create unique index on person (n);
create temp table conv on commit drop as
  select row_number() over (order by kind, k)::int as cn, *, null::uuid as id from (
    select 'channel' kind, 0 k, 'All staff' as name, null::text a, null::text b, null::text student, 750 as msgs
    union all select 'channel', d, 'Department ' || d, null, null, null, 2000 from generate_series(1, :depts) d
    union all select 'private_channel', q, 'Committee ' || q, null, null, null, 500 from generate_series(1, greatest(1, :teachers / 40)) q
    union all select 'group', q, null, null, null, null, 500 from generate_series(1, greatest(1, :teachers / 25)) q
    -- Who writes with whom: three partners each, the first of them the most.
    union all select 'dm', p.n * 10 + j, null, p.id, o.id, null, (array[380, 160, 60])[j] from person p cross join generate_series(1, 3) j join person o on o.n = 1 + (p.n - 1 + (array[1, 7, 31])[j]) % (select count(*) from person)
    union all select 'guardian', s.i, null, load_seed.uid('teacher', 1 + (s.g * 2) % :teachers)::text, load_seed.uid('parent', s.i)::text, s.id, 12 from load_seed.stu s where s.i % 10 = 4) x;
update conv set id = load_seed.uid('conv', cn);
create unique index on conv (cn);
-- Members of each: everybody, the department, or some twenty who sit together in the list.
create temp table mem on commit drop as
  select c.cn, p.id, row_number() over (partition by c.cn order by p.n)::int as m from conv c join person p on case c.kind when 'channel' then c.k = 0 or p.dept = c.k when 'private_channel' then p.n % greatest(1, :teachers / 40) = c.k - 1 when 'group' then p.n / 25 = c.k - 1 else false end
  union all select cn, a, 1 from conv where a is not null union all select cn, b, 2 from conv where b is not null;
create unique index on mem (cn, m);
delete from conv where not exists (select 1 from mem where mem.cn = conv.cn);
-- Bursts of four at one sitting, between nine and seven.
create temp table msg on commit drop as
  select cn, kind, id, seq, at, x.m, size from (
    select c.cn, c.kind, c.id, date ':today' - 363 + ((br * 7919::bigint + c.cn * 104729::bigint) % 362)::int + time '09:00' + ((br * 6151::bigint + c.cn * 15485863::bigint) % 34000) * interval '1 second' + j * interval '95 seconds' + j * br % 7 * interval '4 seconds' as at, br, j, c.msgs from conv c cross join lateral generate_series(1, c.msgs / 4) br cross join generate_series(0, 3) j) y
    join (select cn mcn, count(*)::int size from mem group by 1) z on z.mcn = cn cross join lateral (select 1 + (hashint8(cn * 1000003::bigint + br * 4 + j) & 2147483647) % size as m) x cross join lateral (select 0 as seq) q;
create temp table said on commit drop as select cn, kind, id, row_number() over (partition by cn order by at)::int as seq, at, m, size from msg;
create unique index on said (cn, seq);
analyze said;
analyze mem;
insert into chat_conversations (id, institution_id, kind, name, topic, created_by, student_id, dm_key, safeguarded, last_seq, created_at)
  select c.id, :inst, c.kind, c.name, case when c.kind = 'channel' then 'Notices and questions' end, m.id, c.student, case c.kind when 'dm' then least(c.a collate "C", c.b) || '|' || greatest(c.a collate "C", c.b) when 'guardian' then c.b || '|' || c.a || '|' || c.student end, c.kind = 'guardian', s.last, s.first - interval '1 minute'
    from conv c join mem m on m.cn = c.cn and m.m = 1 join (select cn, max(seq) last, min(at) first from said group by 1) s on s.cn = c.cn order by s.first;
insert into load_seed.audit select created_at, created_by, 'chat', 'chat.conversation-created', 'chat_conversations', id::text, 'chat.conversation-created', jsonb_build_object('kind', kind) from chat_conversations;
insert into chat_members (institution_id, conversation_id, user_id, role, joined_at, last_read_seq, notified_at)
  select :inst, c.id, m.id, case when m.m = 1 and c.kind not in ('dm', 'guardian') then 'owner' else 'member' end, c.created_at, greatest(0, c.last_seq - case when (m.m + v.cn) % 5 < 3 then 0 else (m.m * 7 + v.cn) % 6 end), case when c.kind in ('dm', 'guardian') then l.at end
    from conv v join chat_conversations c on c.id = v.id join mem m on m.cn = v.cn left join lateral (select max(at) at from said s where s.cn = v.cn and s.seq = c.last_seq - 3) l on true order by c.created_at, m.m;
-- One message in fifty is corrected, one in a hundred taken back; in channels two of ten answer in a thread.
insert into chat_messages (id, institution_id, conversation_id, seq, author_id, thread_root_id, body, version, edited_at, deleted_at, deleted_by, created_at)
  select load_seed.uid('msg', s.cn * 1000000::bigint + s.seq), :inst, s.id, s.seq, m.id, case when s.kind in ('channel', 'private_channel') and s.seq % 10 in (1, 2) and s.seq > 10 then load_seed.uid('msg', s.cn * 1000000::bigint + s.seq / 10 * 10) end,
         left(l.body, case when s.kind in ('channel', 'guardian') then 300 else 160 end), case when h % 50 = 0 then 2 else 1 end, case when h % 50 = 0 then s.at + interval '1 minute' end, case when h % 100 = 1 then s.at + interval '3 minutes' end, case when h % 100 = 1 then m.id end, s.at
    from said s join mem m on m.cn = s.cn and m.m = s.m cross join lateral (select (hashint8(s.cn * 1000003::bigint + s.seq) & 2147483647) h) x join load_seed.line l on l.k = 1 + x.h % 20000 order by s.at;
insert into chat_message_versions (institution_id, message_id, version, body, replaced_at) select :inst, id, 1, body || ' And', edited_at from chat_messages where version = 2 order by edited_at;
insert into notifications (institution_id, user_id, module_id, title, body, link, read_at, created_at)
  select :inst, x.id, 'chat', case when x.seq = 1 then 'New conversation from ' else 'New message from ' end || u.name, 'Open Chat to read it.', '/chat?c=' || x.cid, case when random() < 0.85 then x.at + random() * interval '3 hours' end, x.at
    from (select s.cn, s.seq, s.at, s.id cid, o.id, w.id author, s.at - lag(s.at) over (partition by s.cn, o.m order by s.seq) as gap from said s join mem w on w.cn = s.cn and w.m = s.m join mem o on o.cn = s.cn and o.m <> s.m where s.kind in ('dm', 'guardian')) x join users u on u.id = x.author where gap is null or gap > interval '15 minutes' order by x.at;
-- An administrator looks into a conversation with a parent now and then; that is recorded twice.
insert into load_seed.reads select created_at + interval '40 days', load_seed.uid('staff', 1)::text, student_id, 'chat', 'chat.conversation', 'chat_conversations', id::text, 'Safeguarding review' from chat_conversations where kind = 'guardian' and created_at + interval '40 days' < timestamptz ':today' and (hashtext(id::text) & 2147483647) % 25 = 0;
insert into load_seed.audit select at, reader, 'chat', 'chat.reviewed', 'chat_conversations', entity_id, 'chat.reviewed', '{"kind": "guardian"}' from load_seed.reads where kind = 'chat.conversation';
