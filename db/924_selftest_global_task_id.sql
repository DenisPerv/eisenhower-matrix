-- db/924_selftest_global_task_id.sql: selftest of db/046 as admin SQL. Rolls everything back and reports
-- "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-923. Cases: G1 every item has a gid,
-- G2 gids are unique, G3 gids are positive (the start rule is set by 046 itself), G4 a new item
-- gets a gid above all others, G5 changing a gid is refused, G6 moving an item to another list keeps its gid, G7 an insert with
-- an explicit gid of an existing item is refused (unique). Run after 046, 003 and its followers.

do $do$
declare
  total int := 0; failed text := ''; v bigint; v2 bigint; l1 uuid; l2 uuid; made uuid; maxg bigint;
begin
  total := total + 1; if exists (select 1 from public.items where gid is null) then failed := failed || ' G1'; end if;
  total := total + 1; if (select count(*) from public.items) <> (select count(distinct gid) from public.items) then failed := failed || ' G2'; end if;
  total := total + 1; if (select min(gid) from public.items) < 1 then failed := failed || ' G3'; end if;

  select id into l1 from public.lists where archived_at is null order by created_at limit 1;
  select id into l2 from public.lists where archived_at is null and id <> l1 order by created_at limit 1;
  select max(gid) into maxg from public.items;
  insert into public.items (list_id, category, title, status, created_via, created_by)
    values (l1, 'task', 'selftest 924', 'open', 'migration', (select owner_id from public.lists where id = l1)) returning id, gid into made, v;
  total := total + 1; if v is null or v <= maxg then failed := failed || ' G4'; end if;

  total := total + 1;
  begin update public.items set gid = gid + 1000000 where id = made; failed := failed || ' G5';
  exception when others then if sqlstate <> '22023' then failed := failed || ' G5:' || sqlstate; end if; end;

  total := total + 1;
  if l2 is not null then
    update public.items set list_id = l2 where id = made;
    select gid into v2 from public.items where id = made;
    if v2 is distinct from v then failed := failed || ' G6'; end if;
  end if;

  total := total + 1;
  begin insert into public.items (list_id, category, title, status, gid, created_via, created_by)
          values (l1, 'task', 'selftest 924 dup', 'open', v, 'migration', (select owner_id from public.lists where id = l1)); failed := failed || ' G7';
  exception when unique_violation then null; when others then failed := failed || ' G7:' || sqlstate; end;

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    total - (length(failed) - length(replace(failed, ' ', ''))), total, coalesce(nullif(trim(failed), ''), 'none');
end $do$;
