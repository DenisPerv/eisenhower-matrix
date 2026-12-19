-- db/047_down_child_guard.sql: rollback of 047_child_guard.sql. Restores item_links_guard to the 018 body (no agent branch).
-- Rows written while 047 was live keep their created_by (an agent link filled from auth.uid() stays so). Idempotent.
-- After it: 003, 011, the 012 policy block, then the selftests 900-924 (925 then fails by design).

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
  return new;
end $$;
revoke all on function public.item_links_guard() from public, anon, authenticated;
drop trigger if exists item_links_guard on public.item_links;
create trigger item_links_guard before insert or update on public.item_links for each row execute function public.item_links_guard();
