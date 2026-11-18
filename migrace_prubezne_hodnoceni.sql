-- ===========================================================================
-- MIGRACE: průběžné hodnocení klientů a lektoři žáka v diagnostice
-- Spusť v Supabase: SQL Editor -> New query -> vlož -> Run.
-- Migrace je bezpečně opakovatelná. Žádná existující data nemění.
-- ---------------------------------------------------------------------------
-- 1) Tabulka evaluations: lektor jednou za čas (typicky jednou měsíčně)
--    ohodnotí klienta známkami 1–5 jako ve škole, vybere, jestli je potřeba
--    intenzivnější příprava, a napíše krátký komentář. Hodnocení se ukládají
--    a v diagnostice je vidět vývoj v čase i graf.
--    Zapisovat smí každý přihlášený (i lektor). Mazat smí autor hodnocení,
--    administrátor a auditor.
-- 2) Pohled student_lectors: kdo klienta učí a jaký předmět – bere se
--    z rozvrhu (účast na lekcích), takže se nikde nic nevyplňuje ručně.
-- 3) Zálohy z appky nově obsahují i průběžná hodnocení. Starší zálohy
--    (bez hodnocení) jde obnovit dál.
--
-- Spouštěj až po migrace_zalohy_oznaceni_oduceno.sql.
-- ===========================================================================

-- 1) Průběžné hodnocení ------------------------------------------------------
create table if not exists evaluations (
  id            uuid primary key default gen_random_uuid(),
  student_id    uuid not null references students(id) on delete cascade,
  period        date not null,                -- první den hodnoceného měsíce
  subject       text,                         -- nepovinné: za jaký předmět
  attention     smallint not null check (attention     between 1 and 5),  -- pozornost
  activity      smallint not null check (activity      between 1 and 5),  -- aktivita a spolupráce
  independence  smallint not null check (independence  between 1 and 5),  -- samostatnost
  understanding smallint not null check (understanding between 1 and 5),  -- porozumění učivu
  -- Potřeba intenzivnější přípravy:
  --   ok        = současná intenzita je dostačující
  --   homework  = doporučeno více domácího procvičování
  --   frequency = doporučeno navýšit frekvenci doučování
  --   intensive = nutná intenzivnější příprava – výrazné mezery v učivu
  intensity     text not null check (intensity in ('ok', 'homework', 'frequency', 'intensive')),
  comment       text,
  lector_name   text,                         -- kdo hodnotil (jméno z účtu)
  -- Účet autora. Schválně bez cizího klíče: záloha jde obnovit i do nového
  -- projektu, kde účty mají jiná id – hodnocení tím nezmizí.
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now()
);
create index if not exists evaluations_student_idx on evaluations (student_id, period);

alter table evaluations enable row level security;
drop policy if exists eval_read   on evaluations;
drop policy if exists eval_insert on evaluations;
drop policy if exists eval_update on evaluations;
drop policy if exists eval_delete on evaluations;
create policy eval_read   on evaluations for select to authenticated using (true);
create policy eval_insert on evaluations for insert to authenticated
  with check (created_by = auth.uid());
create policy eval_update on evaluations for update to authenticated
  using (is_staff() or created_by = auth.uid())
  with check (is_staff() or created_by = auth.uid());
create policy eval_delete on evaluations for delete to authenticated
  using (is_staff() or created_by = auth.uid());
grant select, insert, update, delete on evaluations to authenticated;


-- 2) Kdo klienta učí ---------------------------------------------------------
-- Jeden řádek = klient + předmět + lektor, s datem poslední lekce. Zrušené
-- lekce a zápisy „lektor u stolu" se nepočítají.
create or replace view student_lectors with (security_invoker = on) as
select
  a.student_id,
  coalesce(nullif(trim(l.subject), ''), '') as subject,
  lec.name                                  as lector_name,
  max(l.starts_at)                          as last_at
from attendance a
join lessons l   on l.id = a.lesson_id
join lectors lec on lec.id = l.lector_id
where l.kind = 'lesson'
  and l.status <> 'cancelled'
group by a.student_id, 2, lec.name;
grant select on student_lectors to authenticated;


-- 3) Zálohy včetně hodnocení -------------------------------------------------
create or replace function public.export_snapshot()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  t      text;
  radky  jsonb;
  vystup jsonb := '{}'::jsonb;
begin
  if not public.is_admin() then
    raise exception 'Zálohu smí stáhnout jen administrátor.';
  end if;

  foreach t in array array['rooms','lectors','students','lessons','attendance','work_log',
                           'payments','credit_log','diagnostics','materials','notifications',
                           'evaluations','profiles']
  loop
    execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]''::jsonb) from public.%I x', t) into radky;
    vystup := vystup || jsonb_build_object(t, radky);
  end loop;

  return jsonb_build_object(
    'app',        'poradys-zaloha',
    'version',    1,
    'created_at', now(),
    'tables',     vystup
  );
end $$;

revoke all     on function public.export_snapshot() from public, anon;
grant  execute on function public.export_snapshot() to authenticated;

-- Obnova NAHRADÍ všechna provozní data obsahem zálohy, v jedné transakci.
-- Tabulka evaluations je nepovinná: starší záloha ji nemá, a pak po obnově
-- zůstane prázdná (stejně jako ostatní data se vrací do stavu zálohy).
create or replace function public.restore_snapshot(p_snapshot jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  povinne text[] := array['rooms','lectors','students','lessons','attendance','work_log',
                          'payments','credit_log','diagnostics','materials','notifications'];
  poradi  text[] := povinne || array['evaluations'];
  t       text;
  radky   jsonb;
  sloupce text;
  pocty   jsonb := '{}'::jsonb;
begin
  if not public.is_admin() then
    raise exception 'Zálohu smí obnovit jen administrátor.';
  end if;

  if p_snapshot->>'app' is distinct from 'poradys-zaloha' then
    raise exception 'Tohle není záloha z PoraDys.';
  end if;
  foreach t in array povinne loop
    if jsonb_typeof(p_snapshot->'tables'->t) is distinct from 'array' then
      raise exception 'V záloze chybí tabulka %.', t;
    end if;
  end loop;
  if jsonb_array_length(p_snapshot->'tables'->'rooms') = 0 then
    raise exception 'Záloha je prázdná, nic jsem neobnovil.';
  end if;

  alter table public.lessons    disable trigger user;
  alter table public.attendance disable trigger user;

  truncate table public.evaluations, public.notifications, public.materials, public.diagnostics,
                 public.credit_log, public.payments, public.work_log, public.attendance,
                 public.lessons, public.students, public.lectors, public.rooms;

  foreach t in array poradi loop
    radky := coalesce(p_snapshot->'tables'->t, '[]'::jsonb);
    if jsonb_typeof(radky) = 'array' and jsonb_array_length(radky) > 0 then
      -- materials.created_by míří na účet, který po havárii nemusí existovat.
      select string_agg(quote_ident(c.column_name), ', ') into sloupce
        from information_schema.columns c
       where c.table_schema = 'public'
         and c.table_name = t
         and (radky->0) ? c.column_name
         and not (t = 'materials' and c.column_name = 'created_by');

      execute format('insert into public.%I (%s) select %s from jsonb_populate_recordset(null::public.%I, $1)',
                     t, sloupce, sloupce, t) using radky;
    end if;
    pocty := pocty || jsonb_build_object(t, case when jsonb_typeof(radky) = 'array' then jsonb_array_length(radky) else 0 end);
  end loop;

  alter table public.lessons    enable trigger user;
  alter table public.attendance enable trigger user;

  return pocty;
end $$;

revoke all     on function public.restore_snapshot(jsonb) from public, anon;
grant  execute on function public.restore_snapshot(jsonb) to authenticated;

-- Ať web o nové tabulce a pohledu ví hned.
notify pgrst, 'reload schema';

-- Kontrola po spuštění:
--   select count(*) from evaluations;
--   select * from student_lectors limit 10;
