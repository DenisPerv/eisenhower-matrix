-- db/054_preferences_merge.sql: preferences are written by key, never as a whole row (HomeOS wave 5 #4, Maksym 2026-12-19:
-- "не перетирать изменения в базе данных"). Until now the board and the phone app upserted the whole prefs object they built, which
-- held only the keys that version knew: an older client (or a test that put back a snapshot) dropped every newer key and every
-- change another device had made meanwhile.
--
--   merge_preferences(p_app, p_patch, p_remove default '{}') -> jsonb   the caller's own row of p_app becomes
--                         (prefs - p_remove) || p_patch: the keys in p_patch are set, the keys named in p_remove are removed, every
--                         other key stays as it is. No row yet: one is made from p_patch. Returns the merged prefs.
--                         p_app: 'tasksdashboard' (board and phone app), 'harness-ui' (the harness page's view, zoom, panels, the
--                         Configurations tab), 'devices' (the devices page's remembered choices). 'harness' is refused: its limits
--                         row is versioned and written only by harness_prefs_write (db/041).
--                         p_patch must be an object; p_remove an array of key names. 64 KB at most (009 preferences_prefs_size).
--
-- Security invoker: the 003 policy prefs_own (own rows only) and the table grants decide, exactly as for the REST upsert it replaces.
-- The version and updated_at columns move on as before (002 preferences_touch). Error codes: 42501 not signed in, 22023 bad value.
-- Additive and re-runnable. Clients without it fall back to read, merge, write (TasksDashboard.html mergePrefsRow). Rollback
-- 054_down_preferences_merge.sql (drops the function; never touches a row). Selftest 932_selftest_preferences_merge.sql.

create or replace function public.merge_preferences(p_app text, p_patch jsonb, p_remove text[] default '{}') returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare me uuid := auth.uid(); v jsonb; rm text[] := coalesce(p_remove, '{}');
begin
  if me is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if p_app is null or p_app not in ('tasksdashboard', 'harness-ui', 'devices') then
    raise exception 'merge_preferences writes tasksdashboard, harness-ui or devices (harness: harness_prefs_write)' using errcode = '22023';
  end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then raise exception 'the patch is an object' using errcode = '22023'; end if;
  if octet_length(p_patch::text) > 65536 then raise exception 'the patch is larger than 64 KB' using errcode = '22023'; end if;
  insert into public.preferences as p (profile_id, app, prefs) values (me, p_app, p_patch - rm)
  on conflict (profile_id, app) do update set prefs = (p.prefs - rm) || excluded.prefs
  returning p.prefs into v;
  return v;
end $$;

revoke all on function public.merge_preferences(text, jsonb, text[]) from public, anon;
grant execute on function public.merge_preferences(text, jsonb, text[]) to authenticated;
