-- Made-up text for the module files that follow: 20,000 lines of 4 to 40 words and 4,000 paragraphs of 60 to 180, from about 1,300 words, common ones far more often than rare ones, so that a text search has something to search.
create unlogged table load_seed.vocab as
  select row_number() over (order by md5(s || e))::int as k, s || e as w
    from unnest(string_to_array('the and class work please room paper exam book note plan report design model circuit test result office student teacher lecture question answer chapter unit project group library form date week month morning evening record change method value table figure sample draft point signal force energy matter market cost price record system network code data graph matrix vector proof theorem limit series number function source story novel poem language grammar history culture society policy law right duty court state nation region river soil plant cell gene protein drug patient care health safety hostel bus fee receipt account budget staff team leader meeting visit event club sport match prize award journal article review survey map site machine tool part engine motor pump valve bridge beam load stress strain metal steel cement water power supply cable switch sensor camera screen page link file folder email phone message reply help support idea reason', ' ')) s,
         unnest(array['','s','ed','ing','er','ly','ness','al','able','ment']) e;
create unique index on load_seed.vocab (k);
create unlogged table load_seed.line as
  select k, words, upper(left(b, 1)) || substr(b, 2) || (case when k % 6 = 0 then '?' else '.' end) as body
    from (select x.k, count(*)::int words, string_agg(v.w, ' ' order by j) b
            from (select k, j, 1 + floor((select count(*) from load_seed.vocab) * power(random(), 2.5))::int as v from generate_series(1, 20000) k, lateral generate_series(1, 4 + (k * 7) % 37) j) x join load_seed.vocab v on v.k = x.v group by x.k) y;
create unique index on load_seed.line (k);
create unlogged table load_seed.para as
  select p as k, string_agg(l.body, ' ' order by j) as body from generate_series(1, 4000) p cross join lateral generate_series(1, 4 + p % 4) j join load_seed.line l on l.k = 1 + (p * 7 + j * 1301) % 20000 group by p;
create unique index on load_seed.para (k);
analyze load_seed.vocab, load_seed.line, load_seed.para;
