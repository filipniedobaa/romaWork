-- ===========================================================================
-- ODUČENÉ HODINY KLIENTŮ PO MĚSÍCÍCH – jen čte, nic nemění
-- Spusť v Supabase: SQL Editor -> New query -> vlož -> Run, pak „Export" do CSV.
-- Jeden řádek = jeden klient: kolik hodin se mu strhlo v září, říjnu,
-- listopadu a prosinci, celkem vyčerpáno, zaplaceno a zůstatek.
-- Slouží k porovnání se starou evidencí měsíc po měsíci. Stejná čísla
-- ukazuje karta klienta v kartotéce po výběru měsíce.
-- ===========================================================================
select
  sc.name                                                                    as klient,
  case when sc.status = 'former' then 'bývalý' else 'aktivní' end            as stav,
  coalesce(sum(c.hours) filter (where c.lesson_date >= '2026-09-01' and c.lesson_date < '2026-10-01'), 0) as zari_h,
  coalesce(sum(c.hours) filter (where c.lesson_date >= '2026-10-01' and c.lesson_date < '2026-11-01'), 0) as rijen_h,
  coalesce(sum(c.hours) filter (where c.lesson_date >= '2026-11-01' and c.lesson_date < '2026-12-01'), 0) as listopad_h,
  coalesce(sum(c.hours) filter (where c.lesson_date >= '2026-12-01' and c.lesson_date < '2027-01-01'), 0) as prosinec_h,
  sc.used_hours                                                              as vycerpano_celkem_h,
  sc.paid_hours                                                              as zaplaceno_celkem_h,
  sc.balance_hours                                                           as zustatek_h
from student_credit sc
left join credit_log c on c.student_id = sc.student_id
group by sc.student_id, sc.name, sc.status, sc.used_hours, sc.paid_hours, sc.balance_hours
order by sc.name;
