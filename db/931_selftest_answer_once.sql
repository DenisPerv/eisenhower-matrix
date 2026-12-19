-- db/931_selftest_answer_once.sql: selftest of db/053 (one answer wins on a card with two answers) as admin SQL. Rolls everything
-- back and reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-930.
-- Both clients write an answer the same way: a versioned REST PATCH of items.details (the board's answerDecision with status done; the
-- phone's TDData.saveTask with the sheet's other fields in the same write; an in-place check card writes details alone). Cases:
-- W the first answer and a second, different one (refused with the first answerer's name and label, nothing of the write kept);
-- K what stays allowed (the same answer, Undo back to null, the harness's reset, a new round, other fields, admin SQL); N the name.
-- Fixtures: H1 and H2 (household people, editors), AG (household agent, editor). Run after 053, 003, 011, the 012 policy block and 900-930.

do $do$
declare
  h1 uuid := gen_random_uuid(); h2 uuid := gen_random_uuid(); ag uuid := gen_random_uuid();
  ls uuid; c uuid; k uuid; dec jsonb := '{"decision": {"v": 1, "kind": "delegate", "label_1": "Accept", "label_0": "Decline", "answer": null}}';
begin
  execute $f$create function public._ao_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      if p is null then perform set_config('request.jwt.claims', '', true); return; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated',
        'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now())) - 60)))::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._ao(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._ao_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('ao.total', (coalesce(nullif(current_setting('ao.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('ao.nf', (coalesce(nullif(current_setting('ao.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('ao.f', coalesce(current_setting('ao.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  -- the clients' write: details.decision.answer, answered_by, answered_at, plus status when given (the board closes the card)
  execute $f$create function public._ao_answer(p_id uuid, p_v text, p_who text, p_status text) returns text language sql as $b$
    select public._ao(format($q$update public.items set details = jsonb_set(details, '{decision}', (details -> 'decision')
      || jsonb_build_object('answer', %s::jsonb, 'answered_by', %L, 'answered_at', now()))%s where id = %L$q$,
      quote_literal(p_v), p_who, case when p_status is null then '' else format(', status = %L', p_status) end, p_id)) $b$$f$;
  execute 'grant execute on function public._ao_as(uuid), public._ao(text), public._ao_chk(text, text, text), public._ao_answer(uuid, text, text, text) to authenticated';
  perform set_config('ao.total', '0', true); perform set_config('ao.nf', '0', true); perform set_config('ao.f', '', true);

  -- ---------- fixtures (admin) ----------
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-ao-h1@example.invalid', 'human', true), ('st-ao-h2@example.invalid', 'human', true), ('st-ao-ag@example.invalid', 'agent', true);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-ao-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (h2, 'st-ao-h2@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ag, 'st-ao-ag@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  insert into auth.identities (id, user_id, provider_id, provider, identity_data)
    select gen_random_uuid(), u, u::text, 'email', json_build_object('sub', u, 'email', e)
      from (values (h1, 'st-ao-h1@example.invalid'), (h2, 'st-ao-h2@example.invalid'), (ag, 'st-ao-ag@example.invalid')) x(u, e);
  update public.profiles set handle = 'st-ao-h1' where id = h1;
  update public.profiles set handle = 'st-ao-h2' where id = h2;
  update public.profiles set handle = 'st-ao-ag' where id = ag;
  update public.profiles set display_name = 'Selftest One' where id = h1;
  perform public._ao_as(h1);
  ls := public.create_list('AO selftest');
  perform public._ao_as(null);
  insert into public.list_members (list_id, profile_id, role) values (ls, h2, 'editor'), (ls, ag, 'editor') on conflict do nothing;
  insert into public.items (list_id, category, title, created_by, details) values (ls, 'task', 'ao-card', h1, dec) returning id into c;
  insert into public.items (list_id, category, title, created_by, details) values
    (ls, 'task', 'ao-check', h1, '{"decision": {"v": 1, "kind": "check", "in_place": true, "label_1": "Accept", "label_0": "Needs changes", "answer": null}}') returning id into k;

  -- ---------- W: the first answer wins ----------
  perform public._ao_as(h1);
  perform public._ao_chk('W1 the board: the first answer, with status done', public._ao_answer(c, '1', 'st-ao-h1', 'done'), 'ok:1');
  perform public._ao_as(h2);
  perform public._ao_chk('W2 a second, different answer is refused with the first one', public._ao_answer(c, '0', 'st-ao-h2', 'done'),
                         'ERR 22023 already answered by Selftest One: Accept');
  perform public._ao_chk('W3 the phone: the other answer with other fields in the same write', public._ao(format(
    $q$update public.items set title = 'changed', details = jsonb_set(details, '{decision,answer}', '0') where id = %L$q$, c)), 'ERR 22023%');
  perform public._ao_chk('W4 nothing of the refused writes is kept', (select title || '|' || (details -> 'decision' ->> 'answer') || '|' || (details -> 'decision' ->> 'answered_by')
                          from public.items where id = c), 'ao-card|1|st-ao-h1');
  perform public._ao_chk('W5 an in-place check card (details alone)', public._ao_answer(k, '0', 'st-ao-h2', null), 'ok:1');
  perform public._ao_as(h1);
  perform public._ao_chk('W6 its second answer is refused too', public._ao_answer(k, '1', 'st-ao-h1', null), 'ERR 22023 already answered by st-ao-h2: Needs changes');
  perform public._ao_as(ag);
  perform public._ao_chk('W7 an agent cannot turn it either', public._ao(format($q$update public.items set details = jsonb_set(details, '{decision,answer}', '0') where id = %L$q$, c)), 'ERR 22023%');

  -- ---------- K: what stays allowed ----------
  perform public._ao_as(h2);
  perform public._ao_chk('K1 the same answer again', public._ao_answer(c, '1', 'st-ao-h2', null), 'ok:1');
  perform public._ao_chk('K2 other fields of an answered card', public._ao(format($q$update public.items set title = 'ao-card 2' where id = %L$q$, c)), 'ok:1');
  perform public._ao_as(h1);
  perform public._ao_chk('K3 Undo: back to null', public._ao(format($q$update public.items set status = 'open', details = jsonb_set(details, '{decision,answer}', 'null') where id = %L$q$, c)), 'ok:1');
  perform public._ao_as(h2);
  perform public._ao_chk('K4 then another answer', public._ao_answer(c, '0', 'st-ao-h2', 'done'), 'ok:1');
  perform public._ao_as(ag);
  perform public._ao_chk('K5 the harness resets an unproven answer', public._ao(format($q$update public.items set details = jsonb_set(details, '{decision,answer}', 'null') where id = %L$q$, c)), 'ok:1');
  perform public._ao_chk('K6 a new round: a new decision object', public._ao(format($q$update public.items set details = jsonb_build_object('decision', %L::jsonb -> 'decision') where id = %L$q$, dec, k)), 'ok:1');
  perform public._ao_as(h1);
  perform public._ao_chk('K7 its first answer', public._ao_answer(k, '1', 'st-ao-h1', null), 'ok:1');
  perform public._ao_as(null);
  perform public._ao_chk('K8 admin SQL may correct an answer', public._ao(format($q$update public.items set details = jsonb_set(details, '{decision,answer}', '0') where id = %L$q$, k)), 'ok:1');
  perform public._ao_chk('K9 no client runs the trigger function', has_function_privilege('authenticated', 'public.items_decision_answer_once()', 'execute')::text, 'false');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('ao.total')::int - current_setting('ao.nf')::int,
    current_setting('ao.total'), coalesce(nullif(current_setting('ao.f'), ''), 'none');
end $do$;
