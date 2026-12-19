-- db/053_decision_answer_once.sql: one answer wins on a card with two answers (HomeOS harness wave 4, W4-4, ask-first A8). Before,
-- a second answer from another tab, the phone or a person who had not seen the first one silently replaced it. Now a write that turns
-- a set details.decision.answer (1 or 0) into the other value is refused with 22023 "already answered by <name>: <label>", where name
-- is the display name of the first answer's answered_by handle and label its label_1 or label_0. Still allowed: the same answer again,
-- an answer back to null (the board's Undo; the harness resetting a card, protected.js; a new round, claim.js), a new decision without
-- an answer, and admin SQL. The free-text "## Your answer" of a Delegate card stays a version compare (README Limits). Re-runnable.
-- Selftest db/931_selftest_answer_once.sql. Rollback db/053_down_decision_answer_once.sql.
-- After it: 003, 011, the 012 policy block, then the selftests 900-931. Applied last, right before the local test (plan W4-16).

create or replace function public.items_decision_answer_once() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_admin boolean := session_user in ('postgres', 'supabase_admin') and nullif(current_setting('request.jwt.claims', true), '') is null;
  v_old jsonb := old.details -> 'decision'; v_new jsonb := new.details -> 'decision'; v_name text; v_label text;
begin
  if v_admin or jsonb_typeof(v_old) is distinct from 'object' or jsonb_typeof(v_new) is distinct from 'object' then return new; end if;
  if (v_old -> 'answer') in ('1'::jsonb, '0'::jsonb) and (v_new -> 'answer') in ('1'::jsonb, '0'::jsonb)
     and (v_new -> 'answer') <> (v_old -> 'answer') then
    select coalesce(nullif(btrim(p.display_name), ''), p.handle) into v_name from public.profiles p where p.handle = v_old ->> 'answered_by';
    v_label := case when (v_old -> 'answer') = '1'::jsonb then v_old ->> 'label_1' else v_old ->> 'label_0' end;
    raise exception 'already answered by %: %', coalesce(v_name, nullif(v_old ->> 'answered_by', ''), 'someone'), coalesce(nullif(v_label, ''), 'answered')
      using errcode = '22023';
  end if;
  return new;
end $$;
drop trigger if exists items_decision_answer_once on public.items;
create trigger items_decision_answer_once before update of details on public.items
  for each row execute function public.items_decision_answer_once();

revoke all on function public.items_decision_answer_once() from public, anon, authenticated;
