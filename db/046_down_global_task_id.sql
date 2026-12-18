-- db/046_down_global_task_id.sql: rollback of 046_global_task_id.sql. Drops the guard and the gid column (its identity and
-- unique constraint go with it). Global numbers given out are lost; per-list numbers (items.num) are untouched.
-- Sorts before 046 and is a no-op there (nothing to drop).

drop trigger if exists items_gid_guard on public.items;
drop function if exists public.items_gid_guard();
alter table public.items drop column if exists gid;
