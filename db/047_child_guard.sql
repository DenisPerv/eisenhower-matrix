-- db/047_child_guard.sql: agent-made child tasks (HomeOS harness wave 2, W2-12db; Annex T board-page--plan-rows-v3.md).
-- item_links_guard (018) is re-created as 018's body plus one branch for a live parent link written by an agent login
-- (a profile of kind 'agent'): depth 1 and at most 5 live agent-made children per parent. People's links are unchanged.
-- An agent-made link is one whose created_by is an agent profile; when an agent writes a link with no created_by (a REST
-- insert), the guard fills it from auth.uid(), so the cap counts it later. Rules of the new branch (texts name no item):
--   the parent has a live parent itself              -> 22023 'an agent-made child cannot have children'
--   the child already has live children              -> 22023 'an agent-made child cannot have children'
--   the parent has 5 live agent-made children        -> 54000 'this task already has 5 agent-made children'
-- A child made by a person, or a person's link under an agent-made child, is not checked. Duplicates are stopped by the
-- existing items.dedup_key; no index is added (plan v4 dropped Annex T's origin-key index).
-- Down: 047_down_child_guard.sql (restores the 018 body). Idempotent.
-- After it: 003, 011, the 012 policy block, then the selftests 900-925 (925 is this file's).

create or replace function public.item_links_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.kind = 'blocks' then
    raise exception 'blocks links are stored as depends_on (from = the later task)' using errcode = '22023';
  end if;
  new.changed_at := clock_timestamp();
  if new.removed_at is not null or new.kind not in ('depends_on', 'parent') then return new; end if;
  if exists (select 1 from public.items i where i.id in (new.from_item, new.to_item) and i.deleted_at is not null) then
    raise exception 'a linked task is deleted' using errcode = '22023';
  end if;
  if exists (select 1 from public.items i join public.lists l on l.id = i.list_id
              where i.id in (new.from_item, new.to_item) and l.archived_at is not null) then
    raise exception 'this list is archived' using errcode = '42501';
  end if;
  if public.link_would_loop(new.from_item, new.to_item, new.kind) then
    raise exception 'this link would make a loop' using errcode = '22023';
  end if;
  if new.kind = 'parent' and exists (select 1 from public.item_links l where l.from_item = new.from_item and l.kind = 'parent'
                                        and l.removed_at is null and l.to_item <> new.to_item) then
    raise exception 'this task already has a parent' using errcode = '22023';
  end if;
  if (select count(*) from public.item_links l where l.removed_at is null and (l.from_item = new.from_item or l.to_item = new.from_item)) >= 200 then
    raise exception 'too many links on this task' using errcode = '54000';
  end if;
  -- 047: a parent link written by an agent login
  if new.kind = 'parent' then
    if new.created_by is null and auth.uid() is not null
       and exists (select 1 from public.profiles p where p.id = auth.uid() and p.kind = 'agent') then
      new.created_by := auth.uid();
    end if;
    if exists (select 1 from public.profiles p where p.id = new.created_by and p.kind = 'agent') then
      if exists (select 1 from public.item_links l where l.from_item = new.to_item and l.kind = 'parent' and l.removed_at is null)
         or exists (select 1 from public.item_links l where l.to_item = new.from_item and l.kind = 'parent' and l.removed_at is null) then
        raise exception 'an agent-made child cannot have children' using errcode = '22023';
      end if;
      if (select count(*) from public.item_links l join public.profiles p on p.id = l.created_by
           where l.to_item = new.to_item and l.kind = 'parent' and l.removed_at is null and p.kind = 'agent'
             and l.from_item <> new.from_item) >= 5 then
        raise exception 'this task already has 5 agent-made children' using errcode = '54000';
      end if;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.item_links_guard() from public, anon, authenticated;
drop trigger if exists item_links_guard on public.item_links;
create trigger item_links_guard before insert or update on public.item_links for each row execute function public.item_links_guard();

-- final check: the guard is a definer with a fixed search_path, executable by nobody, and carries the 047 branch
do $$
begin
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'item_links_guard' and p.prosecdef
                    and coalesce(p.proconfig, '{}') @> array['search_path=""']
                    and p.prosrc like '%agent-made children%') then
    raise exception '047: item_links_guard is not the 047 definer body';
  end if;
  if has_function_privilege('authenticated', 'public.item_links_guard()', 'execute')
     or has_function_privilege('anon', 'public.item_links_guard()', 'execute') then
    raise exception '047: item_links_guard is executable by anon or authenticated';
  end if;
end $$;
