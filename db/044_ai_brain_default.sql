-- db/044_ai_brain_default.sql: Harness v2 (HomeOS plan piped-munching-beaver, task T2, 2026-12-07, Maksym:
-- "AI Brain по умолчанию"). New lists get autonomy 'ai_brain'; the household "HomeOS - " lists still on 'guided'
-- are moved to 'ai_brain', set by Maksym's profile (autonomy.js counts AI Brain only when a household person set it).
-- Changes a column default and data only: set_autonomy, guards, grants and RLS are untouched (no re-run of 032/038).
-- Every move is logged in autonomy_events (action 'autonomy', new->>'via' = 'db/044').
--
-- Rollback (lists moved by this file):
--   update public.lists l set autonomy = 'guided', autonomy_set_by = null, autonomy_set_at = null
--     from public.autonomy_events e where e.new->>'via' = 'db/044' and e.target_kind = 'list' and e.target_id = l.id;
--   alter table public.lists alter column autonomy set default 'guided';

alter table public.lists alter column autonomy set default 'ai_brain';

do $$
declare
  mk uuid := (select id from public.profiles where handle = 'maksym');
  r record;
begin
  if mk is null then raise exception 'profile maksym missing'; end if;
  for r in select id, autonomy from public.lists
           where name like 'HomeOS - %' and archived_at is null and autonomy = 'guided' loop
    update public.lists set autonomy = 'ai_brain', autonomy_set_by = mk, autonomy_set_at = now() where id = r.id;
    insert into public.autonomy_events (actor_id, target_kind, target_id, action, old, new)
    values (mk, 'list', r.id, 'autonomy', jsonb_build_object('autonomy', r.autonomy), jsonb_build_object('autonomy', 'ai_brain', 'via', 'db/044'));
  end loop;
end $$;
