-- db/045_agent_list_intake_default.sql: a list homeos-agent creates starts with both intake boxes on (2026-12-10, Anastasiia:
-- "switch both checkboxes on by default when you create lists"): e2e_self ("Agent runs e2e") and notify_telegram ("Notify on Telegram").
--
--   agent_create_list(p_name, p_owner, p_default_category)   the body of db/027 with three changes: the new row gets
--     e2e_self = true and notify_telegram = true; the change is logged in autonomy_events (action 'intake', actor the agent);
--     the returned row also names e2e_self and notify_telegram.
--
-- What does not change: lists that exist (no data statement here); create_list (a person's own new list still starts with both
-- unset); set_intake stays the only way to change a list's intake and stays household people only (D69) - the agent cannot
-- tick or untick anything afterwards, on this list or any other. The default is a household person's decision applied by admin SQL.
-- A person unticks either box in List settings or on the harness page's Lists tab.
--
-- Additive and re-runnable. Re-run it after 027_agent_lists.sql, which puts the old body back. Then 003_rls.sql and its followers
-- as usual, 912_selftest_agent_lists.sql and 923_selftest_agent_list_intake.sql. Rollback: 045_down_agent_list_intake_default.sql.

create or replace function public.agent_create_list(p_name text, p_owner text default 'maksym', p_default_category text default 'task')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_owner uuid; v_name text; v_base text; v_slug text; v_i int := 1; v_clash uuid; v_arch timestamptz; v_n int;
begin
  if not public.agent_lists_caller() then raise exception 'only homeos-agent may use this function' using errcode = '42501'; end if;
  v_name := public.agent_lists_name(p_name);
  select p.id into v_owner from public.profiles p
   where p.handle = lower(trim(coalesce(p_owner, ''))) and p.kind = 'human' and p.is_household;
  if v_owner is null then raise exception 'the owner must be a household person' using errcode = '22023'; end if;
  if p_default_category is not null and not public.can_use_category(p_default_category) then
    raise exception 'this category is not available' using errcode = '22023';
  end if;
  select count(*) into v_n from public.lists where owner_id = v_owner and archived_at is null;
  if v_n >= public.setting('household_lists') then raise exception 'list limit reached' using errcode = '54000'; end if;
  select id, archived_at into v_clash, v_arch from public.lists
   where owner_id = v_owner and lower(trim(name)) = lower(v_name) order by archived_at nulls first limit 1;
  if v_clash is not null then
    raise exception 'this owner already has a list named %', v_name using errcode = '23505',
      detail = case when v_arch is null then 'live' else 'archived' end, hint = v_clash::text;
  end if;
  v_base := trim(both '-' from left(lower(regexp_replace(v_name, '[^A-Za-z0-9]+', '-', 'g')), 50));
  if v_base = '' then v_base := 'list-' || substr(md5(random()::text || clock_timestamp()::text), 1, 6); end if;
  v_slug := v_base;
  while exists (select 1 from public.lists where owner_id = v_owner and slug = v_slug) loop
    v_i := v_i + 1; v_slug := v_base || '-' || v_i;
  end loop;
  insert into public.lists (slug, name, default_category, owner_id, created_by, e2e_self, notify_telegram, sort)
  values (v_slug, v_name, p_default_category, v_owner, auth.uid(), true, true,
          coalesce((select max(sort) + 1 from public.lists where owner_id = v_owner), 1))
  returning id into v_id;
  insert into public.list_members (list_id, profile_id, role, added_by) values (v_id, v_owner, 'owner', auth.uid());
  insert into public.list_members (list_id, profile_id, role, added_by)
  select v_id, p.id, 'editor', auth.uid() from public.profiles p
   where p.id <> v_owner and p.is_household and (p.kind = 'human' or p.handle = 'homeos-agent');
  perform public.autonomy_log('list', v_id, 'intake',
    jsonb_build_object('e2e_self', null, 'notify_telegram', null, 'stage_report', null),
    jsonb_build_object('e2e_self', true, 'notify_telegram', true, 'stage_report', null));
  return (select jsonb_build_object('id', l.id, 'slug', l.slug, 'name', l.name, 'sort', l.sort, 'owner_id', l.owner_id,
                                    'archived_at', l.archived_at, 'default_category', l.default_category,
                                    'e2e_self', l.e2e_self, 'notify_telegram', l.notify_telegram)
            from public.lists l where l.id = v_id);
end $$;

revoke all on function public.agent_create_list(text, text, text) from public, anon;
grant execute on function public.agent_create_list(text, text, text) to authenticated;
