-- db/930_selftest_person_approval.sql: selftest of db/052 (a household person approves a plan on the board) as admin SQL. Rolls
-- everything back and reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-929.
-- Cases: C the plan text cut and hash against test/fixtures/plan-hash-cases.json (the rows between the cases markers are written by
-- tools/plan-hash-cases-sql.mjs; test/person-approval.test.js checks them against the file); R refusals (an agent, a guest, a viewer,
-- a stale version, no ready line, a plan sent back); A the approval as written; F forged person approvals refused (agent, the person
-- by REST); K what stays allowed (other edits, a master's approval); M the mode at approval; G grants.
-- Fixtures: H1 (household person, list owner), GU (a guest, editor of the list), VW (household person, viewer), AG (household agent, editor).
-- Run after 052, 003, 011, the 012 policy block and 900-929.

do $do$
declare
  h1 uuid := gen_random_uuid(); gu uuid := gen_random_uuid(); vw uuid := gen_random_uuid(); ag uuid := gen_random_uuid();
  ls uuid; p uuid; c uuid; nr uuid; sb uuid; r jsonb; v int; rec record; plan text;
begin
  execute $f$create function public._pa_as(p uuid) returns void language plpgsql as $b$
    begin reset role;
      if p is null then perform set_config('request.jwt.claims', '', true); return; end if;
      perform set_config('request.jwt.claims', json_build_object('sub', p, 'role', 'authenticated',
        'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now())) - 60)))::text, true);
      set local role authenticated; end $b$$f$;
  execute $f$create function public._pa(q text) returns text language plpgsql as $b$
    declare n int; v text;
    begin if q ~* '^\s*select' then execute q into v; return coalesce(v, 'null');
          else execute q; get diagnostics n = row_count; return 'ok:' || n; end if;
    exception when others then return 'ERR ' || sqlstate || ' ' || left(sqlerrm, 80); end $b$$f$;
  execute $f$create function public._pa_chk(p_tag text, p_got text, p_pat text) returns void language plpgsql as $b$
    begin perform set_config('pa.total', (coalesce(nullif(current_setting('pa.total', true), ''), '0')::int + 1)::text, true);
      if p_got is null or p_got not like p_pat then
        perform set_config('pa.nf', (coalesce(nullif(current_setting('pa.nf', true), ''), '0')::int + 1)::text, true);
        perform set_config('pa.f', coalesce(current_setting('pa.f', true), '') || p_tag || ' ' || coalesce(p_got, 'null') || '; ', true);
      end if; end $b$$f$;
  execute 'grant execute on function public._pa_as(uuid), public._pa(text), public._pa_chk(text, text, text) to authenticated';
  perform set_config('pa.total', '0', true); perform set_config('pa.nf', '0', true); perform set_config('pa.f', '', true);

  -- ---------- C: the cut and the hash ----------
  for rec in select * from (
    -- cases:start
    values
      (E'ready line, appended result below', E'## Plan\nstep 1\n\nType: implement\nPlan v1 ready for approval · plan-x-7 · 2026-12-19 10:00\n\n## Result\nlater', E'## Plan\nstep 1\n\nType: implement\nPlan v1 ready for approval · plan-x-7 · 2026-12-19 10:00', 'hllepjlgclonplglbkgehbcdabmfdngbfinlknohieoijckbebjeedgbdnmopooakf'),
      (E'CRLF and trailing spaces', E'## Plan  \r\nstep 1\t\r\n\r\nPlan v1 ready for approval · plan-x-7 · t   \r\n', E'## Plan\nstep 1\n\nPlan v1 ready for approval · plan-x-7 · t', 'hlfllcdaagoileacfjlhaaegcpkbhkpmccbcbjlkpgngcjflhjegboecdmokkjdedc'),
      (E'plan v2 below v1', E'## Plan\nv1\nPlan v1 ready for approval · s1 · t\nChanges needed (plan v1): more\n\n## Plan v2\nv2\nPlan v2 ready for approval · s2 · t\nApproved by Max · plan v2 · 2026-12-19 10:30', E'## Plan\nv1\nPlan v1 ready for approval · s1 · t\nChanges needed (plan v1): more\n\n## Plan v2\nv2\nPlan v2 ready for approval · s2 · t', 'hlolapmppfglefohmkpjmgoikdgjpibeeigmhkdegncdlobdafhckebidbnhcjhbba'),
      (E'no ready line, approval line cuts', E'## Plan\nstep\n\nApproved by master-1 · plan v1 · 2026-12-19 10:30\n## Result\nx', E'## Plan\nstep', 'hliefblnmmmjedlecdbnllmmjiaiipkkgebjcgjaakdpjlbafplaoppaecocmohjlp'),
      (E'no ready line, no approval: whole text', E'  just a plan\nwith two lines  \n\n', E'just a plan\nwith two lines', 'hlbgamhjjhiapaepiegakaagkbpjiehlfcikejbmcmpklhijffkdagkmahibebgele'),
      (E'ready word boundary: readyX is not a ready line', E'## Plan\nPlan v3 ready for approvalX\nmore', E'## Plan\nPlan v3 ready for approvalX\nmore', 'hlgaaojcbfgfnihhflamiecbighnfbfnfaehhjepkamkofngngcpjnbgdalmocicpl'),
      (E'unicode text', E'## План\nкрок 1 · ü\nPlan v4 ready for approval · plan-ü · t', E'## План\nкрок 1 · ü\nPlan v4 ready for approval · plan-ü · t', 'hlbgbpodkklpapmkkbbommlamhpokffllllikjdpajmniojbganbgajgfkilgecbii'),
      (E'empty', E'', E'', 'hlejbgckkipofchchkpafbfkcoppmfbpikinaekhekmkpbpjkcakplpphbnoliboll'),
      (E'CR only line ends', E'a\rb\rPlan v1 ready for approval\rafter', E'a\nb\nPlan v1 ready for approval', 'hllcbmadjlmiehenmlabimpihooaigkioafmglpjnkebocaddpgjckenjdddilaihp')
    -- cases:end
  ) as t(name, body, plan_text, hl) loop
    perform public._pa_chk('C plan_text ' || rec.name, (public.plan_text(rec.body) = rec.plan_text)::text, 'true');
    perform public._pa_chk('C plan_hash_hl ' || rec.name, public.plan_hash_hl(public.plan_text(rec.body)), rec.hl);
  end loop;
  perform public._pa_chk('C1 hex and hl name the same hash', (public.plan_hash_canon('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')
                                                              = 'hlghijklmnopabcdefghijklmnopabcdefghijklmnopabcdefghijklmnopabcdef')::text, 'true');
  perform public._pa_chk('C2 not a hash', coalesce(public.plan_hash_canon('person:x'), 'null'), 'null');

  -- ---------- fixtures (admin) ----------
  insert into ops.signup_allowlist (email_lower, kind, is_household) values
    ('st-pa-h1@example.invalid', 'human', true), ('st-pa-gu@example.invalid', 'human', false),
    ('st-pa-vw@example.invalid', 'human', true), ('st-pa-ag@example.invalid', 'agent', true);
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (h1, 'st-pa-h1@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (gu, 'st-pa-gu@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (vw, 'st-pa-vw@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'),
    (ag, 'st-pa-ag@example.invalid', 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}');
  insert into auth.identities (id, user_id, provider_id, provider, identity_data)
    select gen_random_uuid(), u, u::text, 'email', json_build_object('sub', u, 'email', e)
      from (values (h1, 'st-pa-h1@example.invalid'), (gu, 'st-pa-gu@example.invalid'), (vw, 'st-pa-vw@example.invalid'), (ag, 'st-pa-ag@example.invalid')) x(u, e);
  update public.profiles set handle = 'st-pa-' || left(id::text, 8) where id in (h1, gu, vw, ag);
  update public.profiles set display_name = 'Selftest Person' where id = h1;
  perform public._pa_as(h1);
  ls := public.create_list('PA selftest');
  perform public._pa_as(null);
  insert into public.list_members (list_id, profile_id, role) values (ls, gu, 'editor'), (ls, vw, 'viewer'), (ls, ag, 'editor')
    on conflict do nothing;
  plan := E'## Plan\nstep 1\n\n## Person check\nOpen it.\n\nType: implement\nPlan v2 ready for approval · plan-pa-1 · 2026-12-19 10:00';
  insert into public.items (list_id, category, title, created_by, body_md, ai) values
    (ls, 'task', 'pa-parent', h1, '', '{}'::jsonb) returning id into p;
  insert into public.items (list_id, category, title, created_by, body_md, ai) values
    (ls, 'task', 'pa-child', h1, plan, '{"plan_rounds": 2, "attempts": {"plan": 3, "do": 1}}'::jsonb) returning id into c;
  insert into public.items (list_id, category, title, created_by, body_md) values (ls, 'task', 'pa-no-ready', h1, E'## Plan\nno line') returning id into nr;
  insert into public.items (list_id, category, title, created_by, body_md) values
    (ls, 'task', 'pa-sent-back', h1, plan || E'\nChanges needed (plan v2): more detail') returning id into sb;
  insert into public.item_links (from_item, to_item, kind, created_by) values (c, p, 'parent', h1);
  update public.items set autonomy = 'manual', autonomy_set_by = h1, autonomy_set_at = now() where id = p;
  v := (select version from public.items where id = c);

  -- ---------- M: the mode at approval ----------
  perform public._pa_chk('M1 a child inherits its parent''s mode', public.item_effective_mode(c), 'manual');
  update public.items set autonomy = 'ai_brain', autonomy_set_by = ag where id = p;
  perform public._pa_chk('M2 AI Brain set by an agent counts as Guided', public.item_effective_mode(c), 'guided');
  update public.items set autonomy = 'ai_brain', autonomy_set_by = h1 where id = p;
  perform public._pa_chk('M3 AI Brain set by a household person', public.item_effective_mode(c), 'ai_brain');
  v := (select version from public.items where id = c);

  -- ---------- R: refusals ----------
  perform public._pa_as(ag);
  perform public._pa_chk('R1 an agent cannot use the RPC', public._pa(format('select public.approve_plan(%L, %s)', c, v)), 'ERR 42501%');
  perform public._pa_as(gu);
  perform public._pa_chk('R2 a guest cannot', public._pa(format('select public.approve_plan(%L, %s)', c, v)), 'ERR 42501%');
  perform public._pa_as(vw);
  perform public._pa_chk('R3 a household viewer cannot', public._pa(format('select public.approve_plan(%L, %s)', c, v)), 'ERR 42501%');
  perform public._pa_as(h1);
  perform public._pa_chk('R4 a stale version', public._pa(format('select public.approve_plan(%L, %s)', c, v - 1)), 'ERR PT409%');
  perform public._pa_chk('R5 no ready line', public._pa(format('select public.approve_plan(%L, %s)', nr, (select version from public.items where id = nr))), 'ERR 22023%');
  perform public._pa_chk('R6 a plan sent back', public._pa(format('select public.approve_plan(%L, %s)', sb, (select version from public.items where id = sb))), 'ERR 22023%');

  -- ---------- A: the approval ----------
  r := public.approve_plan(c, v);
  perform public._pa_as(null);
  perform public._pa_chk('A1 by person:<uid>', (select ai -> 'approval' ->> 'by' from public.items where id = c), 'person:' || h1::text);
  perform public._pa_chk('A2 approver, source, version, mode', (select concat_ws('|', ai -> 'approval' ->> 'approver', ai -> 'approval' ->> 'source',
                          ai -> 'approval' ->> 'plan_version', ai -> 'approval' ->> 'mode_at_approval') from public.items where id = c),
                         'Selftest Person|board|2|ai_brain');
  perform public._pa_chk('A3 the hash covers the plan text', (select (ai -> 'approval' ->> 'plan_hash' = public.plan_hash_hl(public.plan_text(body_md)))::text
                          from public.items where id = c), 'true');
  perform public._pa_chk('A4 the line', (select body_md from public.items where id = c), plan || E'\n\nApproved by Selftest Person · plan v2 · 20__-__-__ __:__');
  perform public._pa_chk('A5 rounds and plan attempts dropped, do kept', (select concat_ws('|', ai ? 'plan_rounds', ai -> 'attempts' ? 'plan', ai -> 'attempts' ->> 'do')
                          from public.items where id = c), 'f|f|1');
  perform public._pa_chk('A6 the version moved', ((r ->> 'version')::int = v + 1 and (select version from public.items where id = c) = v + 1)::text, 'true');
  perform public._pa_chk('A7 at is ISO', (select ai -> 'approval' ->> 'at' from public.items where id = c), '20__-__-__T__:__:__.___Z');
  perform public._pa_as(h1);
  perform public._pa_chk('A8 a second approval of the same text', public._pa(format('select public.approve_plan(%L, %s)', c, v + 1)), 'ERR 22023%');

  -- ---------- F: forged person approvals ----------
  perform public._pa_as(ag);
  perform public._pa_chk('F1 an agent writes a person approval', public._pa(format(
    $q$update public.items set ai = jsonb_set(ai, '{approval,by}', to_jsonb('person:' || %L)) where id = %L$q$, vw, c)), 'ERR 22023%');
  perform public._pa_chk('F2 an agent puts a person approval on another task', public._pa(format(
    $q$update public.items set ai = jsonb_build_object('approval', jsonb_build_object('by', 'person:' || %L, 'plan_hash', 'x')) where id = %L$q$, h1, nr)), 'ERR 22023%');
  perform public._pa_chk('F3 an agent creates a task with one', public._pa(format(
    $q$insert into public.items (list_id, category, title, created_via, ai) values (%L, 'task', 'pa-forged', 'script:selftest', jsonb_build_object('approval', jsonb_build_object('by', 'person:' || %L)))$q$, ls, h1)), 'ERR 22023%');
  perform public._pa_as(h1);
  perform public._pa_chk('F4 the person by REST, not through the RPC', public._pa(format(
    $q$update public.items set ai = jsonb_set(ai, '{approval,plan_version}', '9') where id = %L$q$, c)), 'ERR 22023%');

  -- ---------- K: what stays allowed ----------
  perform public._pa_as(ag);
  perform public._pa_chk('K1 an agent edits other fields of an approved task', public._pa(format(
    $q$update public.items set body_md = body_md || E'\n\n## Result\ndone', ai = ai || '{"note": 1}'::jsonb where id = %L$q$, c)), 'ok:1');
  perform public._pa_chk('K2 the approval still covers the plan', (select (ai -> 'approval' ->> 'plan_hash' = public.plan_hash_hl(public.plan_text(body_md)))::text
                          from public.items where id = c), 'true');
  perform public._pa_chk('K3 a master''s approval may replace it', public._pa(format(
    $q$update public.items set ai = jsonb_set(ai, '{approval,by}', '"master-2026-12-19-st"') where id = %L$q$, c)), 'ok:1');

  -- ---------- G: grants ----------
  perform public._pa_as(null);
  perform public._pa_chk('G1 grants', (has_function_privilege('authenticated', 'public.approve_plan(uuid, int)', 'execute')::text || '/'
                                      || has_function_privilege('anon', 'public.approve_plan(uuid, int)', 'execute')::text || '/'
                                      || has_function_privilege('authenticated', 'public.item_effective_mode(uuid)', 'execute')::text || '/'
                                      || has_function_privilege('authenticated', 'public.plan_hash_hl(text)', 'execute')::text), 'true/false/false/true');

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %',
    current_setting('pa.total')::int - current_setting('pa.nf')::int,
    current_setting('pa.total'), coalesce(nullif(current_setting('pa.f'), ''), 'none');
end $do$;
