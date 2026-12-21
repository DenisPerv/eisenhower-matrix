-- db/056_project_dir_relative.sql: lists.project_dir may be a path from the HomeOS folder (2026-12-21, harness report error 12: five lists
-- hold a full path of one PC, so their final checks fail on the other). Written 2026-12-21, NOT applied: a person's yes comes first.
--
--   Accepted     null; an absolute Windows (D:\..., D:/...) or POSIX (/...) path, as before; a path from the HomeOS folder, like
--                references/StocksAnalysis, which each PC joins to its own HomeOS folder (HomeOS autonomy.js projectDirOf).
--   Refused      any ".." segment and control characters, as before; for a path from the HomeOS folder also a drive or any other ":"
--                (D:x), a leading "\" or "~", and a segment that is empty or only dots and spaces (Windows reads ".. " as "..").
--   A link inside HomeOS that points outside it cannot be seen here: the harness checks the real folder before it uses it.
--
-- No stored value changes. The harness must join a relative value to its HomeOS folder before any list gets one. Re-runnable. Run after 034
-- and 038, and again after any re-run of them (they put the absolute-only rule back). Rollback: 056_down_project_dir_relative.sql.
-- Selftest: 917_selftest_project_dir_list_order.sql.

alter table public.lists drop constraint if exists lists_project_dir_path;
alter table public.lists add constraint lists_project_dir_path check (
  project_dir is null or (
    char_length(project_dir) between 2 and 260
    and project_dir !~ '(^|[\\/])\.\.([\\/]|$)'
    and project_dir !~ '[[:cntrl:]]'
    and (project_dir ~ '^([A-Za-z]:[\\/]|/)'
         or (project_dir !~ '^[\\~]' and project_dir !~ ':' and project_dir !~ '(^|[\\/])[. ]*([\\/]|$)'))));

CREATE OR REPLACE FUNCTION public.set_project_dir(p_list uuid, p_dir text, p_expected text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_dir text := nullif(btrim(p_dir), ''); v_exp text := nullif(btrim(p_expected), ''); v_cur text; v_arch timestamptz;
        v_found boolean;
begin
  if not public.autonomy_is_household_human() then
    raise exception 'the project folder is set by household people' using errcode = '42501';
  end if;
  select true, project_dir, archived_at into v_found, v_cur, v_arch from public.lists where id = p_list;
  if v_found is null or not public.has_list_role(p_list, array['owner', 'editor']) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_arch is not null then raise exception 'this list is archived' using errcode = '42501'; end if;
  if v_dir is not null and (char_length(v_dir) > 260 or char_length(v_dir) < 2
       or v_dir ~ '(^|[\\/])\.\.([\\/]|$)' or v_dir ~ '[[:cntrl:]]'
       or (v_dir !~ '^([A-Za-z]:[\\/]|/)' and (v_dir ~ '^[\\~]' or v_dir ~ ':' or v_dir ~ '(^|[\\/])[. ]*([\\/]|$)'))) then
    raise exception 'the project folder is a path from the HomeOS folder or an absolute path, at most 260 characters, without ..' using errcode = '22023';
  end if;
  if v_cur is distinct from v_exp then
    raise exception 'the project folder changed meanwhile (now %)', coalesce(v_cur, 'not set') using errcode = 'PT409';
  end if;
  update public.lists set project_dir = v_dir where id = p_list;
  perform public.autonomy_log('list', p_list, 'project_dir', to_jsonb(v_cur), to_jsonb(v_dir));
  return v_dir;
end $function$;
