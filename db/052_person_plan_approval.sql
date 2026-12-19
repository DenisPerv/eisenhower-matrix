-- db/052_person_plan_approval.sql: "Approve plan" for a household person on the board and in the app (HomeOS harness wave 4,
-- W4-2, ask-first A7; a fallback for when no master runs). Four parts, re-runnable:
--   plan_text(body)        the plan text an approval covers, the same cut as HomeOS approve.js planText: CR LF and CR to LF; up to the end of
--                          the last "Plan v<n> ready for approval" line, else before the last "Approved by … · plan v<n> · …" line, else
--                          everything; trailing spaces and tabs trimmed per line; then trimmed.
--   plan_hash_hl(text)     'hl' || the sha256 hex of the UTF-8 text with the digits 0-9 written as g-p (lib/hashform.js letters form).
--   item_effective_mode(id) the task's own mode, else up the live parent chain, else the list's; AI Brain counts only when a household
--                          person set it, else Guided (as HomeOS autonomy.js resolve; the project-setup check of Project rules is the
--                          harness's own and is not repeated here).
--   approve_plan(id, version)  RPC, security definer, household people only (owner or editor of the list): needs a ready line with nothing
--                          sent back below it and no approval of the same text; compare-and-set on version (PT409, never 40001); appends
--                          "Approved by <name> · plan v<n> · <Lisbon yyyy-mm-dd hh:mm>" and writes ai.approval { by: 'person:<uid>',
--                          approver, source: 'board', mode_at_approval, plan_version, plan_hash (hl form), at }, drops ai.plan_rounds and
--                          ai.attempts.plan, like approve.js approve().
--   items_person_approval_guard  trigger: a new or changed ai.approval whose by starts with 'person:' is refused (22023) unless
--                          approve_plan wrote it in this transaction (td.person_approval = the item id) or the write is admin SQL.
-- Selftest db/930_selftest_person_approval.sql. Rollback db/052_down_person_plan_approval.sql.
-- After it: 003, 011, the 012 policy block, 026, 030, 031, 032, 041, 033, then the selftests 900-930.

create or replace function public.plan_text(p_body text) returns text
language plpgsql immutable set search_path = '' as $$
declare
  s text := replace(replace(coalesce(p_body, ''), E'\r\n', E'\n'), E'\r', E'\n');
  ls text[]; n int; i int; v_ready int := 0; v_appr int := 0; v_last int; out text[] := '{}';
begin
  ls := string_to_array(s, E'\n');
  n := coalesce(array_length(ls, 1), 0);
  for i in 1..n loop
    if ls[i] ~ '^Plan v[0-9]+ ready for approval(\M|$)' then v_ready := i; end if;
    if ls[i] ~ '^Approved by .* · plan v[0-9]+ · ' then v_appr := i; end if;
  end loop;
  v_last := case when v_ready > 0 then v_ready when v_appr > 0 then v_appr - 1 else n end;
  for i in 1..v_last loop out := out || regexp_replace(ls[i], '[ \t]+$', ''); end loop;
  return btrim(coalesce(array_to_string(out, E'\n'), ''), E' \t\n\f\v' || U&'\00A0\FEFF');
end $$;

create or replace function public.plan_hash_hl(p_text text) returns text
language sql immutable set search_path = '' as $$
  select 'hl' || translate(encode(sha256(convert_to(coalesce(p_text, ''), 'UTF8')), 'hex'), '0123456789', 'ghijklmnop')
$$;

-- one comparable form of a stored plan hash (hex or hl), else null
create or replace function public.plan_hash_canon(p_hash text) returns text
language sql immutable set search_path = '' as $$
  select case when p_hash ~ '^hl[a-p]{64}$' then p_hash
              when lower(p_hash) ~ '^[0-9a-f]{64}$' then 'hl' || translate(lower(p_hash), '0123456789', 'ghijklmnop')
              else null end
$$;

create or replace function public.item_effective_mode(p_id uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare v_cur uuid := p_id; v_mode text; v_by uuid; v_list uuid; d int := 0; v_next uuid;
begin
  select i.autonomy::text, i.autonomy_set_by, i.list_id into v_mode, v_by, v_list from public.items i where i.id = p_id;
  if v_list is null then return null; end if;
  while (v_mode is null or v_mode = 'inherit') and d < 20 loop
    select i.id, i.autonomy::text, i.autonomy_set_by into v_next, v_mode, v_by
      from public.item_links l join public.items i on i.id = l.to_item
     where l.from_item = v_cur and l.kind = 'parent' and l.removed_at is null and i.deleted_at is null
     limit 1;
    exit when v_next is null;
    v_cur := v_next; v_next := null; d := d + 1;
  end loop;
  if v_mode is null or v_mode = 'inherit' then
    select l.autonomy::text, l.autonomy_set_by into v_mode, v_by from public.lists l where l.id = v_list;
  end if;
  if v_mode is null or v_mode = 'inherit' then return 'guided'; end if;
  if v_mode = 'ai_brain' and not exists (select 1 from public.profiles p where p.id = v_by and p.kind = 'human' and p.is_household) then
    return 'guided';
  end if;
  return v_mode;
end $$;

create or replace function public.approve_plan(p_id uuid, p_version int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid(); it public.items; v_name text; s text; ls text[]; i int; v_ready int := 0; v_n int; v_after text;
  v_body text; v_hash text; v_ai jsonb; v_appr jsonb; v_new int;
begin
  if not public.autonomy_is_household_human() then
    raise exception 'only a household person approves a plan here' using errcode = '42501';
  end if;
  select * into it from public.items where id = p_id and deleted_at is null for update;
  if not found or not public.has_list_role(it.list_id, array['owner', 'editor']) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_version is null or it.version <> p_version then
    raise exception 'the task changed meanwhile (now version %)', it.version using errcode = 'PT409';
  end if;
  s := replace(replace(coalesce(it.body_md, ''), E'\r\n', E'\n'), E'\r', E'\n');
  ls := string_to_array(s, E'\n');
  for i in 1..coalesce(array_length(ls, 1), 0) loop
    if ls[i] ~ '^Plan v[0-9]+ ready for approval(\M|$)' then v_ready := i; end if;
  end loop;
  if v_ready = 0 then raise exception 'no plan is ready for approval on this task' using errcode = '22023'; end if;
  v_n := (substring(ls[v_ready] from '^Plan v([0-9]+) '))::int;
  v_after := coalesce(array_to_string(ls[v_ready + 1:], E'\n'), '');
  if v_after ~ '(^|\n)(Changes needed\M|## Answer \(read )' then
    raise exception 'this plan was sent back: a new plan comes first' using errcode = '22023';
  end if;
  v_hash := public.plan_hash_hl(public.plan_text(s));
  if public.plan_hash_canon(it.ai -> 'approval' ->> 'plan_hash') = v_hash then
    raise exception 'this plan is already approved' using errcode = '22023';
  end if;
  select coalesce(nullif(btrim(display_name), ''), handle) into v_name from public.profiles where id = v_uid;
  v_body := regexp_replace(coalesce(it.body_md, ''), '\s+$', '') || E'\n\nApproved by ' || v_name || ' · plan v' || v_n
            || ' · ' || to_char(now() at time zone 'Europe/Lisbon', 'YYYY-MM-DD HH24:MI');
  v_hash := public.plan_hash_hl(public.plan_text(v_body));   -- hashed as verify reads it: with its own line in place
  v_appr := jsonb_build_object('by', 'person:' || v_uid::text, 'approver', v_name, 'source', 'board',
                               'mode_at_approval', public.item_effective_mode(p_id), 'plan_version', v_n, 'plan_hash', v_hash,
                               'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  v_ai := (case when jsonb_typeof(it.ai) = 'object' then it.ai else '{}'::jsonb end) - 'plan_rounds';
  if jsonb_typeof(v_ai -> 'attempts') = 'object' then v_ai := jsonb_set(v_ai, '{attempts}', (v_ai -> 'attempts') - 'plan'); end if;
  v_ai := v_ai || jsonb_build_object('approval', v_appr);
  perform set_config('td.person_approval', p_id::text, true);
  update public.items set body_md = v_body, ai = v_ai where id = p_id returning version into v_new;
  perform set_config('td.person_approval', '', true);
  return jsonb_build_object('id', p_id, 'num', it.num, 'version', v_new, 'approval', v_appr);
end $$;

-- Not security definer: it only reads the transaction's flag and the caller's claims.
create or replace function public.items_person_approval_guard() returns trigger
language plpgsql set search_path = '' as $$
declare v_admin boolean := session_user in ('postgres', 'supabase_admin') and nullif(current_setting('request.jwt.claims', true), '') is null;
begin
  if coalesce(new.ai -> 'approval' ->> 'by', '') like 'person:%'
     and (tg_op = 'INSERT' or (new.ai -> 'approval') is distinct from (old.ai -> 'approval'))
     and not v_admin
     and coalesce(current_setting('td.person_approval', true), '') is distinct from new.id::text then
    raise exception 'a person''s plan approval is written only by approve_plan' using errcode = '22023';
  end if;
  return new;
end $$;
drop trigger if exists items_person_approval_guard on public.items;
create trigger items_person_approval_guard before insert or update on public.items
  for each row execute function public.items_person_approval_guard();

revoke all on function public.plan_text(text), public.plan_hash_hl(text), public.plan_hash_canon(text),
  public.item_effective_mode(uuid), public.approve_plan(uuid, int), public.items_person_approval_guard() from public, anon;
revoke all on function public.item_effective_mode(uuid), public.items_person_approval_guard() from authenticated;
grant execute on function public.plan_text(text), public.plan_hash_hl(text), public.approve_plan(uuid, int) to authenticated;
