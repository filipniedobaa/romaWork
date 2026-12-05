-- ===========================================================================
-- MIGRACE: sloučení dvojích karet klientů + odučení ve 21:00 jen u lekcí se žákem
-- Spusť v Supabase: SQL Editor -> New query -> vlož -> Run.
-- PŘEDTÍM si v Rozvrh -> Nastavení stáhni zálohu (pro jistotu).
-- Migrace je bezpečně opakovatelná. Poslední řádek výsledku napíše, kolik
-- karet sloučila.
-- ---------------------------------------------------------------------------
-- 1) Dvojí karty. Když měli dva klienti v kartotéce úplně stejné jméno
--    (třeba „Cabalová Tereza" dvakrát), rozvrh při ukládání lekce vzal
--    kteroukoli z nich. Platby tak mohly být na jedné kartě a odučené hodiny
--    na druhé – jedna karta pak ukazovala dluh, druhá přeplatek.
--    Karty se stejným jménem (bez ohledu na velká/malá písmena a mezery
--    okolo) se sloučí do jedné: přejdou platby, lekce, čerpání kreditu,
--    diagnostiky i hodnocení. Prázdné údaje karty se doplní z té druhé.
--    Zůstatek sloučené karty = součet obou, nic se neztratí.
-- 2) Stejné jméno už nepůjde založit podruhé – kartotéka v tu chvíli
--    upozorní, že klient už existuje.
-- 3) Automatické odučení ve 21:00 označí jen lekce, na kterých je aspoň
--    jeden žák. Zápisy bez žáka (VOLNO, Oběd, poznámky k dostupnosti
--    lektora…) se samy neodučí, takže lektorovi nepřipíšou hodiny. Když je
--    potřeba takový zápis zaplatit (třeba ADMINISTRATIVA), potvrdí se ručně
--    v detailu lekce.
--
-- Spouštěj až po migrace_prubezne_hodnoceni.sql.
-- ===========================================================================

-- 1) Sloučení dvojích karet ---------------------------------------------------
create temporary table if not exists _slouceno (nazev text, ponechana uuid, smazana uuid);
truncate _slouceno;

do $$
declare
  g record;
  k uuid;    -- karta, která zůstane (ta s víc lekcemi)
  d uuid;    -- karta, která se do ní přesune a smaže
begin
  for g in
    select lower(trim(s.name)) as klic,
           -- Zůstane karta s víc lekcemi, pak ta s platbami, pak ta s úhledně
           -- napsaným jménem (velké písmeno, bez mezer okolo).
           array_agg(s.id order by (select count(*) from attendance a where a.student_id = s.id) desc,
                                   (select count(*) from payments p where p.student_id = s.id) desc,
                                   (s.name = trim(s.name) and s.name <> lower(s.name)) desc,
                                   s.since nulls last, s.id) as ids
      from students s
     group by 1
    having count(*) > 1
  loop
    k := g.ids[1];
    foreach d in array g.ids[2:array_length(g.ids, 1)] loop
      insert into _slouceno select name, k, d from students where id = d;

      -- Údaje karty: co chybí, doplní se z druhé karty.
      update students t set
        phone          = coalesce(t.phone, s.phone),
        email          = coalesce(t.email, s.email),
        school         = coalesce(t.school, s.school),
        category       = coalesce(t.category, s.category),
        grade          = coalesce(t.grade, s.grade),
        subjects       = coalesce(t.subjects, s.subjects),
        lector_name    = coalesce(t.lector_name, s.lector_name),
        price_hour     = coalesce(t.price_hour, s.price_hour),
        payment_method = coalesce(t.payment_method, s.payment_method),
        flag           = coalesce(t.flag, s.flag),
        status         = case when t.status = 'active' or s.status = 'active' then 'active' else t.status end,
        contacted      = t.contacted or s.contacted,
        problem        = t.problem or s.problem,
        note           = case when s.note is null or s.note = '' or s.note = t.note then t.note
                              when t.note is null or t.note = '' then s.note
                              else t.note || ' | ' || s.note end
      from students s
      where t.id = k and s.id = d;

      -- Lekce: když byly obě karty na stejné lekci, zůstane jen jedna účast
      -- (jinak by se ta lekce strhla dvakrát).
      delete from attendance a
       where a.student_id = d
         and exists (select 1 from attendance b where b.lesson_id = a.lesson_id and b.student_id = k);
      update attendance set student_id = k where student_id = d;   -- trigger přepočítá kredit

      -- Čerpání kreditu, které se přepočtem nepřesunulo (lekce už smazané úklidem).
      delete from credit_log c
       where c.student_id = d and c.lesson_id is not null
         and exists (select 1 from credit_log c2 where c2.lesson_id = c.lesson_id and c2.student_id = k);
      update credit_log    set student_id = k where student_id = d;

      update payments      set student_id = k where student_id = d;
      update diagnostics   set student_id = k where student_id = d;
      update notifications set student_id = k where student_id = d;
      update evaluations   set student_id = k where student_id = d;

      delete from students where id = d;
    end loop;
    update students set name = trim(name) where id = k and name <> trim(name);
  end loop;
end $$;


-- 2) Stejné jméno podruhé už ne ----------------------------------------------
-- Rozvrh páruje lekce s kartou podle jména, takže dvě karty se stejným
-- jménem nesmí existovat (stejně jako u lektorů – lectors_name_uidx).
create unique index if not exists students_name_uidx on students (lower(trim(name)));


-- 3) Odučení ve 21:00 jen u lekcí se žákem ----------------------------------
create or replace function public.auto_mark_lessons_done()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare n int;
begin
  if extract(hour from now() at time zone 'Europe/Prague') <> 21 then
    return 0;
  end if;

  update public.lessons l
     set done = true,
         status = case when l.status = 'planned' then 'done' else l.status end
   where l.kind = 'lesson'
     and not l.done
     and l.status not in ('cancelled', 'no_show')
     and l.ends_at <= now()
     and (l.starts_at at time zone 'Europe/Prague')::date = (now() at time zone 'Europe/Prague')::date
     and exists (select 1 from public.attendance a where a.lesson_id = l.id);
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.auto_mark_lessons_done() from public, anon, authenticated;

notify pgrst, 'reload schema';

select case when count(*) = 0 then 'Hotovo. Žádné dvojí karty nebyly.'
            else 'Hotovo. Sloučeno karet: ' || count(*) || ' (' || string_agg(nazev, ', ' order by nazev) || ').'
       end as vysledek
from _slouceno;
