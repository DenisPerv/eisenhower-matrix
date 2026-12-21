-- db/056_down_project_dir_relative.sql: rollback of 056_project_dir_relative.sql: the project folder is an absolute path again (034, 038).
-- Stops with an error while a list holds a path from the HomeOS folder: set those lists to an absolute path (or empty) first, on the board.
-- Afterwards selftest 917 fails its relative-path cases (P3, P16, P18 to P23) by design.

do $$ begin
  if exists (select 1 from public.lists where project_dir is not null and project_dir !~ '^([A-Za-z]:[\\/]|/)') then
    raise exception 'a list still has a relative project folder: change it before this rollback';
  end if;
end $$;
alter table public.lists drop constraint if exists lists_project_dir_path;
alter table public.lists add constraint lists_project_dir_path check (
  project_dir is null or (
    char_length(project_dir) between 2 and 260
    and project_dir ~ '^([A-Za-z]:[\\/]|/)'
    and project_dir !~ '(^|[\\/])\.\.([\\/]|$)'
    and project_dir !~ '[[:cntrl:]]'));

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
       or v_dir !~ '^([A-Za-z]:[\\/]|/)' or v_dir ~ '(^|[\\/])\.\.([\\/]|$)' or v_dir ~ '[[:cntrl:]]') then
    raise exception 'the project folder is an absolute path of at most 260 characters, without ..' using errcode = '22023';
  end if;
  if v_cur is distinct from v_exp then
    raise exception 'the project folder changed meanwhile (now %)', coalesce(v_cur, 'not set') using errcode = 'PT409';
  end if;
  update public.lists set project_dir = v_dir where id = p_list;
  perform public.autonomy_log('list', p_list, 'project_dir', to_jsonb(v_cur), to_jsonb(v_dir));
  return v_dir;
end $function$;
