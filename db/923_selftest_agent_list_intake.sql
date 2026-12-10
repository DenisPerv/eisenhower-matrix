-- db/923_selftest_agent_list_intake.sql: selftest of db/045 as admin SQL. Rolls everything back and reports
-- "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-922. Cases: D the default (both intake
-- values on for a list the agent makes, in the returned row and in the table; stage_report and autonomy untouched; one logged
-- intake event by the agent); K what stays as it was (the agent is refused by set_intake; a person's create_list starts unset;
-- the owner unticks through set_intake); P rights. Fixture: H1 (a household person) through an allowlist row; the real
-- homeos-agent profile acts inside the rolled-back transaction. Run after 045, 003 and its followers.

do $do$
declare
  h1 uuid := gen_random_uuid(); ag uuid; made uuid; own uuid; v text;
begin
  select id into ag from public.profiles where handle = 'homeos-agent';
  if ag is null then raise exception 'SELFTEST 0 of 1 passed (rolled back). Failures: no homeos-agent profile'; end if;

  execute $f$create function public._ali_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated')::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._ali(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._ali_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('ali.total', (coalesce(nullif(current_setting('ali.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('ali.nf', (coalesce(nullif(current_setting('ali.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('ali.f', coalesce(current_setting('ali.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute 'grant execute on function public._ali_as(uuid), public._ali(text), public._ali_chk(text, text, text) to authenticated';
  perform set_config('ali.total', '0', true); perform set_config('ali.nf', '0', true); perform set_config('ali.f', '', true);

  insert into ops.signup_allowlist (email_lower, kind, is_household) values ('st-ali-h1@example.invalid', 'human', true);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-ali-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  update public.profiles set handle = 'st-ali-h1' where id = h1;

  -- ---------- D: the default ----------
  perform public._ali_as(ag);
  v := public._ali($q$select public.agent_create_list('St-ali Made', 'st-ali-h1')::text$q$);
  perform public._ali_chk('D1 the returned row says e2e on', v, '%"e2e_self": true%');
  perform public._ali_chk('D2 the returned row says Telegram on', v, '%"notify_telegram": true%');
  reset role;
  select id into made from public.lists where slug = 'st-ali-made' and owner_id = h1;
  perform public._ali_chk('D3 the row: both on, stage report unset',
    (select e2e_self::text || '/' || notify_telegram::text || '/' || coalesce(stage_report::text, 'null') from public.lists where id = made), 'true/true/null');
  perform public._ali_chk('D4 the mode is set by nobody (the column default)',
    (select coalesce(autonomy_set_by::text, 'null') from public.lists where id = made), 'null');
  perform public._ali_chk('D5 one intake event, by the agent',
    (select count(*)::text || '/' || bool_and(actor_id = ag)::text || '/' || max(new ->> 'e2e_self') || '/' || max(new ->> 'notify_telegram')
       from public.autonomy_events where target_kind = 'list' and target_id = made and action = 'intake'), '1/true/true/true');

  -- ---------- K: what stays as it was ----------
  perform public._ali_as(ag);
  perform public._ali_chk('K1 the agent is still refused by set_intake',
    public._ali(format($q$select public.set_intake('list', %L, false, false, null)::text$q$, made)), 'ERR 42501%');
  reset role;
  perform public._ali_chk('K2 the refused call changed nothing',
    (select e2e_self::text || '/' || notify_telegram::text from public.lists where id = made), 'true/true');
  perform public._ali_as(h1);
  own := public.create_list('st-ali own', 'st-ali-own', false);
  reset role;
  perform public._ali_chk('K3 a person''s own new list starts with both unset',
    (select coalesce(e2e_self::text, 'null') || '/' || coalesce(notify_telegram::text, 'null') from public.lists where id = own), 'null/null');
  perform public._ali_as(h1);
  perform public._ali_chk('K4 the owner unticks through set_intake',
    public._ali(format($q$select 'done' from (select public.set_intake('list', %L, false, true, null)) x$q$, made)), 'done');
  reset role;
  perform public._ali_chk('K5 and the row follows',
    (select e2e_self::text || '/' || notify_telegram::text from public.lists where id = made), 'false/true');

  -- ---------- P: rights ----------
  perform public._ali_chk('P1 still a definer with an empty search_path',
    (select p.prosecdef::text || ':' || (coalesce(p.proconfig, '{}') @> array['search_path=""'])::text
       from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname = 'agent_create_list'), 'true:true');
  perform public._ali_chk('P2 anon cannot run it, authenticated can',
    has_function_privilege('anon', 'public.agent_create_list(text, text, text)', 'execute')::text || '/'
    || has_function_privilege('authenticated', 'public.agent_create_list(text, text, text)', 'execute')::text, 'false/true');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('ali.total')::int - current_setting('ali.nf')::int,
    current_setting('ali.total'), coalesce(nullif(current_setting('ali.f'), ''), 'none');
end $do$;
