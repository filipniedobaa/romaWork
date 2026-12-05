-- ===========================================================================
-- KONTROLA HODIN KLIENTŮ – jen čte, nic nemění
-- Spusť v Supabase: SQL Editor -> New query -> vlož celý soubor -> Run.
-- Výsledek je jedna tabulka: co je podezřelé, u kterého klienta a proč.
-- Prázdný výsledek = všechno sedí. Tlačítkem „Export" se dá stáhnout do CSV.
-- ---------------------------------------------------------------------------
-- 1) Karta ukazovala jen část historie – klienti, u kterých stará karta
--    (max. 60 lekcí včetně naplánovaných dopředu) schovávala starší lekce.
--    Čísla (zaplaceno / vyčerpáno / zůstatek) to neovlivnilo, jen seznam.
--    Po nasazení opravy v kartotéce už je vidět všechno.
-- 2) Odučená lekce, za kterou se klientovi nestrhl kredit.
-- 3) Kredit stržený za lekci, která odučená není (nebo na ní klient není).
-- 4) Stržené hodiny nesedí s délkou lekce.
-- 5) Lekce proběhla (od 1. 9.), ale nikdo ji nepotvrdil jako odučenou –
--    kredit se za ni zatím nestrhl.
-- 6) Proběhlá lekce bez žáka – nikomu nic nestrhne. Když je odučená
--    a má lektora, lektorovi se za ni zapsaly hodiny (VOLNO, Oběd…?).
-- 7) Možná dvojí karta téhož klienta (stejné jméno bez diakritiky nebo
--    s prohozeným jménem a příjmením) – hodiny se pak dělí mezi dvě karty.
-- ===========================================================================

with
norm as (   -- jméno bez diakritiky, malými písmeny, slova seřazená
  select s.id, s.name, s.status,
         (select string_agg(w, ' ' order by w)
            from unnest(regexp_split_to_array(
                   lower(translate(trim(s.name),
                     'áäčďéěëíňóöřšťúůüýžÁÄČĎÉĚËÍŇÓÖŘŠŤÚŮÜÝŽ',
                     'aacdeeeinoorstuuuyzAACDEEEINOORSTUUUYZ')), '\s+')) w
           where w <> '') as k
  from students s
),
lesson_rank as (  -- pořadí lekcí klienta od nejnovější, jak je řadila stará karta
  select a.student_id, l.starts_at,
         count(*) over (partition by a.student_id) as total,
         row_number() over (partition by a.student_id order by l.starts_at desc) as rn
  from attendance a join lessons l on l.id = a.lesson_id
)

-- 1) Karta ukazovala jen část historie
select '1 Karta ukazovala jen část historie (opraveno)' as kontrola,
       s.name as klient,
       r.total - 60 as pocet,
       'V rozvrhu ' || r.total || ' lekcí, stará karta ukázala jen 60 nejnovějších (od '
         || to_char(r.starts_at at time zone 'Europe/Prague', 'DD. MM. YYYY')
         || '). Čísla kreditu byla správně, chyběl jen seznam.' as detail
from lesson_rank r join students s on s.id = r.student_id
where r.rn = 60 and r.total > 60

union all
-- 2) Odučená lekce bez strženého kreditu
select '2 Odučená lekce, kredit se nestrhl', s.name, 1,
       to_char(l.starts_at at time zone 'Europe/Prague', 'DD. MM. YYYY HH24:MI') || ' · ' || coalesce(l.subject, '')
from lessons l
join attendance a on a.lesson_id = l.id
join students s   on s.id = a.student_id
where l.done and l.kind = 'lesson'
  and not exists (select 1 from credit_log c where c.lesson_id = l.id and c.student_id = a.student_id)

union all
-- 3) Kredit stržený za lekci, která odučená není / klient na ní není
select '3 Kredit stržen, ale lekce není odučená', s.name, c.hours,
       to_char(l.starts_at at time zone 'Europe/Prague', 'DD. MM. YYYY HH24:MI') || ' · stav ' || l.status
         || case when not exists (select 1 from attendance a where a.lesson_id = l.id and a.student_id = c.student_id)
                 then ' · klient už na lekci není' else '' end
from credit_log c
join lessons l  on l.id = c.lesson_id
join students s on s.id = c.student_id
where not l.done or l.kind <> 'lesson'
   or not exists (select 1 from attendance a where a.lesson_id = l.id and a.student_id = c.student_id)

union all
-- 4) Stržené hodiny nesedí s délkou lekce
select '4 Stržené hodiny nesedí s délkou lekce', s.name, c.hours,
       to_char(l.starts_at at time zone 'Europe/Prague', 'DD. MM. YYYY HH24:MI') || ' · lekce trvá '
         || round((extract(epoch from (l.ends_at - l.starts_at)) / 3600.0)::numeric, 2) || ' h, strženo ' || c.hours || ' h'
from credit_log c
join lessons l  on l.id = c.lesson_id
join students s on s.id = c.student_id
where l.done and c.hours <> round((extract(epoch from (l.ends_at - l.starts_at)) / 3600.0)::numeric, 2)

union all
-- 5) Proběhlé, ale nepotvrzené lekce od 1. 9.
select '5 Lekce proběhla, ale není potvrzená jako odučená', s.name,
       round(sum(extract(epoch from (l.ends_at - l.starts_at)) / 3600.0)::numeric, 2),
       'lekcí: ' || count(*) || ' (' || string_agg(to_char(l.starts_at at time zone 'Europe/Prague', 'DD. MM.'), ', ' order by l.starts_at) || ')'
from lessons l
join attendance a on a.lesson_id = l.id
join students s   on s.id = a.student_id
where l.kind = 'lesson' and not l.done and l.status = 'planned'
  and l.starts_at >= timestamptz '2026-09-01 00:00 Europe/Prague'
  and l.ends_at < now() - interval '1 day'
group by s.name

union all
-- 6) Proběhlé lekce bez žáka od 1. 9. (budoucí zápisy se nevypisují)
select case when l.done and l.lector_id is not null
            then '6a Zápis bez žáka – lektorovi zapsány hodiny'
            else '6b Zápis bez žáka – nic se nepočítá' end,
       'lektor: ' || coalesce(lec.name, '—'),
       round((extract(epoch from (l.ends_at - l.starts_at)) / 3600.0)::numeric, 2),
       to_char(l.starts_at at time zone 'Europe/Prague', 'DD. MM. YYYY HH24:MI') || ' · ' || coalesce(nullif(l.subject, ''), '(bez názvu)')
         || ' · ' || coalesce(l.room_id, '') || case when l.done then ' · odučeno' else '' end
from lessons l
left join lectors lec on lec.id = l.lector_id
where l.kind = 'lesson' and l.status <> 'cancelled'
  and l.starts_at >= timestamptz '2026-09-01 00:00 Europe/Prague'
  and l.starts_at < now()
  and not exists (select 1 from attendance a where a.lesson_id = l.id)

union all
-- 7) Možná dvojí karta
select '7 Možná dvojí karta téhož klienta', n1.name, null,
       'Stejné jméno má i karta „' || n2.name || '"' || case when n2.status = 'former' then ' (bývalý)' else '' end
from norm n1 join norm n2 on n1.k = n2.k and n1.id < n2.id

order by 1, 2;
