-- db/055_agent_selftest_list.sql: homeos-agent may open and close the harness's test list _selftest, and nothing else
-- (wave 5 #7, Maksym 2026-12-19: "Agent gets the right"). Until now `HomeOS-TasksBoardHarness/tools/tasksdb.js test-list open|close`
-- signed in as Maksym, so every device that runs the installer's final verify held Maksym's own board password (TASKSDB_MAKSYM_*),
-- also Anastasiia's laptop. With this function the verify signs in as the agent and no person's password is needed on a device
-- that is not theirs.
--
--   agent_selftest_list(p_action 'open' | 'close') -> jsonb { id, action, archived_at, cancelled }
--   - callable by one login only: the profile with handle 'homeos-agent', kind agent, household (agent_lists_caller, db/027).
--     People, telegram-bot, other agents and anon are refused (42501).
--   - acts on one list only: slug '_selftest' owned by the household person 'maksym' (its owner since the harness began). No list id
--     is taken from the caller, so it cannot be pointed at a real list.
--   - open: creates the list when it is missing (owner maksym, not shared), un-archives it, and makes the members the harness needs:
--     every other household person and homeos-agent editor, telegram-bot contributor. The owner row is never touched.
--   - close: cancels every open item on it (status 'cancelled'), then archives it. Items are not soft-deleted: an agent may not delete
--     items (items_before_write, db/010), and this function does not lift that rule. Done and cancelled items stay as they are.
-- Nothing here changes another list, an owner, an item outside _selftest, or a person's rights.
--
-- Error codes: 42501 not allowed, 22023 bad action / no such list / no owner. Additive and re-runnable. Selftest: 933. Down: 055_down.
-- Order after this file: 003 (it revokes functions from public and anon only, so the grant below survives), 011, the 012 policy block, 900-933.

create or replace function public.agent_selftest_list(p_action text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_act   text := lower(trim(coalesce(p_action, '')));
  v_owner uuid; v_id uuid; v_arch timestamptz; v_n int := 0;
begin
  if not public.agent_lists_caller() then raise exception 'only homeos-agent may use this function' using errcode = '42501'; end if;
  if v_act not in ('open', 'close') then raise exception 'action is open or close' using errcode = '22023'; end if;
  select p.id into v_owner from public.profiles p where p.handle = 'maksym' and p.kind = 'human' and p.is_household;
  if v_owner is null then raise exception 'the _selftest owner maksym is not a household person' using errcode = '22023'; end if;
  select l.id, l.archived_at into v_id, v_arch from public.lists l
   where l.owner_id = v_owner and l.slug = '_selftest' order by l.archived_at nulls first limit 1;

  if v_act = 'open' then
    if v_id is null then
      insert into public.lists (slug, name, default_category, owner_id, created_by, sort)
      values ('_selftest', '_selftest', 'task', v_owner, auth.uid(),
              coalesce((select max(sort) + 1 from public.lists where owner_id = v_owner), 1))
      returning id into v_id;
      insert into public.list_members (list_id, profile_id, role, added_by) values (v_id, v_owner, 'owner', auth.uid());
    elsif v_arch is not null then
      update public.lists set archived_at = null where id = v_id;
    end if;
    insert into public.list_members (list_id, profile_id, role, added_by)
    select v_id, p.id, case when p.handle = 'telegram-bot' then 'contributor' else 'editor' end, auth.uid()
      from public.profiles p
     where p.id <> v_owner and p.is_household and (p.kind = 'human' or p.handle in ('homeos-agent', 'telegram-bot'))
    on conflict (list_id, profile_id) do update set role = excluded.role
     where public.list_members.role <> 'owner' and public.list_members.role <> excluded.role;
  else
    if v_id is null then raise exception 'no _selftest list' using errcode = '22023'; end if;
    if v_arch is null then
      update public.items set status = 'cancelled'
       where list_id = v_id and deleted_at is null and status not in ('done', 'cancelled');
      get diagnostics v_n = row_count;
      update public.lists set archived_at = now() where id = v_id;
    end if;
  end if;
  return (select jsonb_build_object('id', l.id, 'action', v_act, 'archived_at', l.archived_at, 'cancelled', v_n)
            from public.lists l where l.id = v_id);
end $$;

revoke all on function public.agent_selftest_list(text) from public, anon;
grant execute on function public.agent_selftest_list(text) to authenticated;
