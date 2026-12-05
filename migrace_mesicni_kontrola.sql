-- ===========================================================================
-- MIGRACE: měsíční kontrola hodin a peněz (stránka kontrola.html)
-- Spusť v Supabase: SQL Editor -> New query -> vlož -> Run.
-- Migrace jen přidává funkce, žádná data nemění. Je bezpečně opakovatelná.
-- ---------------------------------------------------------------------------
-- month_check(měsíc)      – vezme všechny lekce měsíce z rozvrhu a porovná je
--                           s tím, co se strhlo klientům (credit_log) a co se
--                           zapsalo lektorům (work_log). Vrátí součty, rozpis
--                           po lektorech, nepotvrzené lekce a nesoulady.
-- confirm_month_lessons   – proběhlé, ale nepotvrzené lekce se žákem označí
--                           jako odučené (stejně jako „Vše odučeno" v rozvrhu).
-- resync_month            – znovu přepočítá kredit klientů i hodiny lektorů
--                           všech lekcí měsíce přesně podle rozvrhu.
-- clients_check()         – vyúčtování všech klientů (záložka Klienti):
--                           zaplaceno, odučeno po měsících, zůstatek, upozornění.
-- Všechno smí jen administrátor.
--
-- Spouštěj až po migrace_dvoji_karty.sql.
-- ===========================================================================

create or replace function public.month_check(p_month date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  d0 date := date_trunc('month', p_month)::date;
  d1 date := (date_trunc('month', p_month) + interval '1 month')::date;
  t0 timestamptz := d0::timestamp at time zone 'Europe/Prague';
  t1 timestamptz := d1::timestamp at time zone 'Europe/Prague';
  vysledek jsonb;
begin
  if not public.is_admin() then
    raise exception 'Kontrolu měsíce smí jen administrátor.';
  end if;

  with
  l as (   -- lekce měsíce (bez zápisů „lektor u stolu")
    select x.*,
           round((extract(epoch from (x.ends_at - x.starts_at)) / 3600.0)::numeric, 2) as h,
           (select count(*) from attendance a where a.lesson_id = x.id) as n_st,
           lec.name as lector, coalesce(lec.hourly_rate, 0) as rate,
           (select string_agg(s.name, ', ' order by s.name)
              from attendance a join students s on s.id = a.student_id where a.lesson_id = x.id) as students
      from lessons x
      left join lectors lec on lec.id = x.lector_id
     where x.kind = 'lesson' and x.starts_at >= t0 and x.starts_at < t1
  ),
  c as (   -- strženo klientům v měsíci
    select cl.*, coalesce(s.price_hour, 0) as price, s.price_hour is null as no_price
      from credit_log cl join students s on s.id = cl.student_id
     where cl.lesson_date >= d0 and cl.lesson_date < d1
  ),
  w as (   -- zapsáno lektorům v měsíci
    select wl.*, coalesce(lec.hourly_rate, 0) as rate, lec.name as lector
      from work_log wl join lectors lec on lec.id = wl.lector_id
     where wl.work_date >= d0 and wl.work_date < d1
  ),
  unconf as (
    select * from l
     where not done and status not in ('cancelled', 'no_show') and n_st > 0 and ends_at < now()
  ),
  per_lector as (
    select lector_id,
           max(lector) as lector,
           max(rate) as rate,
           count(*) filter (where done and n_st > 0)              as lessons,
           coalesce(sum(h) filter (where done), 0)                 as schedule_h,
           (select count(*) from unconf u where u.lector_id = l.lector_id) as unconfirmed
      from l where lector_id is not null
     group by lector_id
  ),
  issues as (
    -- odučená lekce, kde stržený kredit nesedí s žáky a délkou lekce
    select 'Kredit klientů nesedí s lekcí' as typ, l.starts_at, l.id,
           coalesce(l.students, '—') || ' · má se strhnout ' || (l.h * l.n_st) || ' h, strženo ' || k.hrs || ' h' as detail
      from l
      cross join lateral (select coalesce(sum(x.hours), 0) as hrs, count(*) as cnt
                            from credit_log x where x.lesson_id = l.id) k
     where l.done and (k.cnt <> l.n_st or abs(k.hrs - l.h * l.n_st) > 0.02)
    union all
    select 'Kredit stržen za neodučenou lekci', l.starts_at, l.id, coalesce(l.students, '—')
      from l where not l.done and exists (select 1 from credit_log x where x.lesson_id = l.id)
    union all
    select 'Lektor nemá zapsané hodiny za odučenou lekci', l.starts_at, l.id, l.lector || ' · ' || coalesce(l.students, '—')
      from l where l.done and l.lector_id is not null and not exists (select 1 from work_log x where x.lesson_id = l.id)
    union all
    select 'Lektor má hodiny za neodučenou lekci', l.starts_at, l.id, coalesce(l.lector, '—') || ' · ' || coalesce(l.students, '—')
      from l where not l.done and exists (select 1 from work_log x where x.lesson_id = l.id)
    union all
    select 'Hodiny lektora nesedí s délkou lekce', l.starts_at, l.id,
           l.lector || ' · lekce ' || l.h || ' h, zapsáno ' || round(x.minutes / 60.0, 2) || ' h'
      from l join work_log x on x.lesson_id = l.id
     where l.done and abs(x.minutes / 60.0 - l.h) > 0.02
    union all
    select 'Odučená lekce bez lektora (nikomu se nezapsaly hodiny)', l.starts_at, l.id,
           coalesce(nullif(l.subject, ''), '') || ' · ' || coalesce(l.students, '—')
      from l where l.done and l.lector_id is null and l.n_st > 0
    union all
    select 'Zápis bez žáka, lektor za něj má hodiny', l.starts_at, l.id,
           l.lector || ' · ' || coalesce(nullif(l.subject, ''), '(bez názvu)') || ' · ' || l.h || ' h'
      from l where l.done and l.lector_id is not null and l.n_st = 0
  )
  select jsonb_build_object(
    'month', to_char(d0, 'YYYY-MM'),
    'summary', (select jsonb_build_object(
        'lessons',      count(*) filter (where n_st > 0 and status <> 'cancelled'),
        'hours',        coalesce(sum(h) filter (where n_st > 0 and status <> 'cancelled'), 0),
        'done',         count(*) filter (where done and n_st > 0),
        'done_h',       coalesce(sum(h) filter (where done and n_st > 0), 0),
        'future',       count(*) filter (where not done and n_st > 0 and status not in ('cancelled', 'no_show') and ends_at >= now()),
        'future_h',     coalesce(sum(h) filter (where not done and n_st > 0 and status not in ('cancelled', 'no_show') and ends_at >= now()), 0),
        'cancelled',    count(*) filter (where status = 'cancelled' and n_st > 0),
        'no_show',      count(*) filter (where status = 'no_show' and not done and n_st > 0),
        'unconfirmed',  (select count(*) from unconf),
        'unconfirmed_h',(select coalesce(sum(h), 0) from unconf)
      ) from l),
    'clients', jsonb_build_object(
        'expected_h', (select coalesce(sum(h * n_st), 0) from l where done),
        'charged_h',  (select coalesce(sum(hours), 0) from c),
        'value_czk',  (select coalesce(round(sum(hours * price)), 0) from c),
        'no_price',   (select count(distinct student_id) from c where no_price)),
    'lectors', jsonb_build_object(
        'expected_h', (select coalesce(sum(h), 0) from l where done and lector_id is not null),
        'logged_h',   (select coalesce(round(sum(minutes) / 60.0, 2), 0) from w),
        'payout_czk', (select coalesce(round(sum(minutes / 60.0 * rate)), 0) from w),
        'no_rate',    (select count(distinct lector_id) from w where rate = 0)),
    'per_lector', coalesce((select jsonb_agg(jsonb_build_object(
        'lector', p.lector,
        'rate', p.rate,
        'lessons', p.lessons,
        'schedule_h', p.schedule_h,
        'logged_h', coalesce((select round(sum(minutes) / 60.0, 2) from w where w.lector_id = p.lector_id), 0),
        'payout_czk', coalesce((select round(sum(minutes / 60.0 * rate)) from w where w.lector_id = p.lector_id), 0),
        'client_h', coalesce((select sum(c.hours) from c join lessons x on x.id = c.lesson_id where x.lector_id = p.lector_id), 0),
        'client_czk', coalesce((select round(sum(c.hours * c.price)) from c join lessons x on x.id = c.lesson_id where x.lector_id = p.lector_id), 0),
        'unconfirmed', p.unconfirmed
      ) order by p.lector) from per_lector p where p.lessons > 0 or p.unconfirmed > 0
        or exists (select 1 from w where w.lector_id = p.lector_id)), '[]'::jsonb),
    'unconfirmed', coalesce((select jsonb_agg(jsonb_build_object(
        'id', u.id, 'starts_at', u.starts_at, 'ends_at', u.ends_at, 'h', u.h,
        'students', u.students, 'lector', u.lector, 'subject', u.subject
      ) order by u.starts_at) from unconf u), '[]'::jsonb),
    'issues', coalesce((select jsonb_agg(jsonb_build_object(
        'typ', i.typ, 'starts_at', i.starts_at, 'id', i.id, 'detail', i.detail
      ) order by i.typ, i.starts_at) from issues i), '[]'::jsonb)
  ) into vysledek;

  return vysledek;
end $$;

revoke all     on function public.month_check(date) from public, anon;
grant  execute on function public.month_check(date) to authenticated;


-- Proběhlé nepotvrzené lekce se žákem -> odučené. p_ids = jen vybrané lekce
-- (null = všechny nepotvrzené v měsíci). Vrací počet označených lekcí.
create or replace function public.confirm_month_lessons(p_month date, p_ids uuid[] default null)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  d0 date := date_trunc('month', p_month)::date;
  t0 timestamptz := d0::timestamp at time zone 'Europe/Prague';
  t1 timestamptz := (d0 + interval '1 month')::date::timestamp at time zone 'Europe/Prague';
  n int;
begin
  if not public.is_admin() then
    raise exception 'Potvrzovat lekce z kontroly smí jen administrátor.';
  end if;
  update lessons l
     set done = true,
         status = case when l.status = 'planned' then 'done' else l.status end
   where l.kind = 'lesson'
     and not l.done
     and l.status not in ('cancelled', 'no_show')
     and l.ends_at < now()
     and l.starts_at >= t0 and l.starts_at < t1
     and exists (select 1 from attendance a where a.lesson_id = l.id)
     and (p_ids is null or l.id = any(p_ids));
  get diagnostics n = row_count;
  return n;
end $$;

revoke all     on function public.confirm_month_lessons(date, uuid[]) from public, anon;
grant  execute on function public.confirm_month_lessons(date, uuid[]) to authenticated;


-- Přepočet podle rozvrhu: kredit klientů a hodiny lektorů všech lekcí měsíce
-- se zahodí a znovu spočítají z lekcí a účastí. Odučené zůstává odučené,
-- nic se nepotvrzuje ani neruší – jen se srovnají záznamy s rozvrhem.
create or replace function public.resync_month(p_month date)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  d0 date := date_trunc('month', p_month)::date;
  t0 timestamptz := d0::timestamp at time zone 'Europe/Prague';
  t1 timestamptz := (d0 + interval '1 month')::date::timestamp at time zone 'Europe/Prague';
  r record;
  n int := 0;
begin
  if not public.is_admin() then
    raise exception 'Přepočet smí jen administrátor.';
  end if;

  for r in select id from lessons where starts_at >= t0 and starts_at < t1 loop
    perform sync_credit_log(r.id);
    n := n + 1;
  end loop;

  delete from work_log w using lessons l
   where w.lesson_id = l.id and l.starts_at >= t0 and l.starts_at < t1
     and (not l.done or l.kind <> 'lesson' or l.lector_id is null);

  insert into work_log (lesson_id, lector_id, work_date, minutes, subject)
  select l.id, l.lector_id, (l.starts_at at time zone 'Europe/Prague')::date,
         greatest(1, round(extract(epoch from (l.ends_at - l.starts_at)) / 60)::int), l.subject
    from lessons l
   where l.done and l.kind = 'lesson' and l.lector_id is not null
     and l.starts_at >= t0 and l.starts_at < t1
  on conflict (lesson_id) do update
    set lector_id = excluded.lector_id, work_date = excluded.work_date,
        minutes = excluded.minutes, subject = excluded.subject;

  return jsonb_build_object('lessons', n);
end $$;

revoke all     on function public.resync_month(date) from public, anon;
grant  execute on function public.resync_month(date) to authenticated;

-- Vyúčtování klientů: jeden řádek = jeden klient. Zaplaceno, odučeno (celkem
-- i po měsících), zůstatek, nepotvrzené a naplánované hodiny a podklady pro
-- upozornění (chybí cena, platby za jinou cenu, podobné jméno jiné karty…).
create or replace function public.clients_check()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare vysledek jsonb;
begin
  if not public.is_admin() then
    raise exception 'Vyúčtování klientů smí jen administrátor.';
  end if;
  with
  st as (
    select s.*,
           lower(translate(trim(s.name), 'áäčďéěëíňóöřšťúůüýžÁÄČĎÉĚËÍŇÓÖŘŠŤÚŮÜÝŽ', 'aacdeeeinoorstuuuyzAACDEEEINOORSTUUUYZ')) as nk
      from students s
  ),
  p as (
    select student_id,
           sum(hours_credit) as paid_h,
           sum(amount_czk)   as paid_czk,
           count(*)          as pays,
           -- platby s penězi (bez převodů a počátečních zůstatků za 0 Kč)
           sum(hours_credit) filter (where amount_czk > 0 and hours_credit > 0) as real_h,
           sum(amount_czk)   filter (where amount_czk > 0 and hours_credit > 0) as real_czk,
           count(*) filter (where amount_czk = 0) as zero_pays,
           max(paid_at) as last_paid
      from payments group by student_id
  ),
  c as (
    select student_id, sum(h) as used_h, max(last_d) as last_lesson,
           jsonb_object_agg(m, h) as months
      from (select student_id, to_char(lesson_date, 'YYYY-MM') as m, sum(hours) as h, max(lesson_date) as last_d
              from credit_log group by 1, 2) x
     group by student_id
  ),
  l as (
    select a.student_id,
           coalesce(sum(round((extract(epoch from (x.ends_at - x.starts_at)) / 3600.0)::numeric, 2))
             filter (where not x.done and x.status not in ('cancelled', 'no_show') and x.ends_at < now()), 0) as unconf_h,
           coalesce(sum(round((extract(epoch from (x.ends_at - x.starts_at)) / 3600.0)::numeric, 2))
             filter (where not x.done and x.status not in ('cancelled', 'no_show') and x.ends_at >= now()), 0) as future_h,
           coalesce(sum(round((extract(epoch from (x.ends_at - x.starts_at)) / 3600.0)::numeric, 2))
             filter (where x.done), 0) as sched_done_h
      from attendance a join lessons x on x.id = a.lesson_id and x.kind = 'lesson'
     group by a.student_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'name', st.name,
      'status', st.status,
      'phone', st.phone,
      'price', st.price_hour,
      'method', st.payment_method,
      'paid_h', coalesce(p.paid_h, 0),
      'paid_czk', coalesce(p.paid_czk, 0),
      'real_h', coalesce(p.real_h, 0),
      'real_czk', coalesce(p.real_czk, 0),
      'zero_pays', coalesce(p.zero_pays, 0),
      'pays', coalesce(p.pays, 0),
      'last_paid', p.last_paid,
      'used_h', coalesce(c.used_h, 0),
      'sched_done_h', coalesce(l.sched_done_h, 0),
      'last_lesson', c.last_lesson,
      'months', coalesce(c.months, '{}'::jsonb),
      'unconf_h', coalesce(l.unconf_h, 0),
      'future_h', coalesce(l.future_h, 0),
      -- jiná karta se stejným příjmením a podobným křestním jménem
      -- (Rýva Max / Rýva Maxmilián) – možná tentýž člověk na dvou kartách
      'similar', (select string_agg(o.name, ', ')
                    from st o
                   where o.id <> st.id
                     and split_part(o.nk, ' ', 1) = split_part(st.nk, ' ', 1)
                     and split_part(o.nk, ' ', 2) <> '' and split_part(st.nk, ' ', 2) <> ''
                     and (left(split_part(o.nk, ' ', 2), 3) = left(split_part(st.nk, ' ', 2), 3)))
    ) order by st.name), '[]'::jsonb)
  from st
  left join p on p.student_id = st.id
  left join c on c.student_id = st.id
  left join l on l.student_id = st.id
  where p.student_id is not null or c.student_id is not null or l.student_id is not null or st.status = 'active'
  into vysledek;
  return vysledek;
end $$;

revoke all     on function public.clients_check() from public, anon;
grant  execute on function public.clients_check() to authenticated;

notify pgrst, 'reload schema';

select 'Hotovo. Měsíční kontrola je připravená.' as vysledek;
