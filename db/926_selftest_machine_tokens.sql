-- db/926_selftest_machine_tokens.sql: selftest of db/048 (assert_no_sensitive skips bounded machine tokens) as admin SQL. Rolls
-- everything back and reports "SELFTEST <n> of <n> passed (rolled back). Failures: none" as the error text, like 900-925.
-- Cases: K<i> every case of HomeOS-TasksBoardHarness/test/fixtures/sensitive-cases.json, embedded below in the cases
-- dollar-quoted block (HomeOS test/machine-tokens.test.js fails when the two differ: copy the file's cases here again); R1-R3 20,000 random
-- md5, sha256 and UUID tokens each pass, alone and inside json; R4 a test card next to each random token is refused;
-- P1 the function is still immutable with search_path ''; P2 authenticated and anon cannot execute it; P3 the items trigger
-- still screens ai through it.
-- Run after 048, 003, 011, the 012 policy block and 900-925.

do $do$
declare
  v_cases jsonb := $cases$[
 {
  "note": "#9610 plan hash, hex: holds the Luhn-valid run 531849272603166, but a bounded 64-hex token is blanked (W3-0)",
  "text": "21b3bfb99d33f7acd72dfc1dde0475a531849272603166f46ff892b647974647",
  "hit": null
 },
 {
  "note": "#9610 plan hash, letters form",
  "text": "hlihbjbfbppdjjfnacdnidfchddegknlaljhokpinimgjhmmfkmffopibmknpnkmkn",
  "hit": null
 },
 {
  "note": "card with spaces",
  "text": "card 4111 1111 1111 1111",
  "hit": "card"
 },
 {
  "note": "card, 16 digits",
  "text": "4111111111111111",
  "hit": "card"
 },
 {
  "note": "16 digits failing Luhn",
  "text": "4111111111111112",
  "hit": null
 },
 {
  "note": "a card-like run inside a URL is not screened",
  "text": "see https://x.test/4111111111111111 here",
  "hit": null
 },
 {
  "note": "Amex grouped 4-6-5",
  "text": "3782 822463 10005",
  "hit": "card"
 },
 {
  "note": "Mastercard 2-series",
  "text": "2223003122003222",
  "hit": "card"
 },
 {
  "note": "12 digits: too short for a card",
  "text": "order 123456789012",
  "hit": null
 },
 {
  "note": "14 digits starting with 1: no card prefix",
  "text": "12345678903555",
  "hit": null
 },
 {
  "note": "IBAN, joined",
  "text": "IBAN PT50000201231234567890154",
  "hit": "IBAN"
 },
 {
  "note": "IBAN, grouped",
  "text": "PT50 0002 0123 1234 5678 9015 4",
  "hit": "IBAN"
 },
 {
  "note": "NIF with a label",
  "text": "nif: 123456789",
  "hit": "ID number"
 },
 {
  "note": "passport with a label",
  "text": "passport no. AB1234567",
  "hit": "ID number"
 },
 {
  "note": "plain text",
  "text": "no numbers at all",
  "hit": null
 },
 {
  "note": "empty",
  "text": "",
  "hit": null
 },
 {
  "note": "#9610 hash inside the ai json of an approval",
  "text": "{\"approval\": {\"plan_hash\": \"21b3bfb99d33f7acd72dfc1dde0475a531849272603166f46ff892b647974647\"}}",
  "hit": null
 },
 {
  "note": "test card straight after a sha256, space between",
  "text": "21b3bfb99d33f7acd72dfc1dde0475a531849272603166f46ff892b647974647 4111111111111111",
  "hit": "card"
 },
 {
  "note": "test card straight before a sha256",
  "text": "5555555555554444 21b3bfb99d33f7acd72dfc1dde0475a531849272603166f46ff892b647974647",
  "hit": "card"
 },
 {
  "note": "test card after a sha256 joined by a dash",
  "text": "21b3bfb99d33f7acd72dfc1dde0475a531849272603166f46ff892b647974647-4012888888881881",
  "hit": "card"
 },
 {
  "note": "40-hex git sha holding the test card 4111111111111111 between letters",
  "text": "ab4111111111111111cdeeeeeeeeeeeeeeeeeeee",
  "hit": null
 },
 {
  "note": "the same run in 41 hex characters is not a bounded token",
  "text": "ab4111111111111111cdeeeeeeeeeeeeeeeeeeeee",
  "hit": "card"
 },
 {
  "note": "the same run in 39 hex characters is not a bounded token",
  "text": "ab4111111111111111cdeeeeeeeeeeeeeeeeeee",
  "hit": "card"
 },
 {
  "note": "the same 40 characters upper case are not a machine token",
  "text": "AB4111111111111111CDEEEEEEEEEEEEEEEEEEEE",
  "hit": "card"
 },
 {
  "note": "a 40-hex token glued to a word is not bounded",
  "text": "xab4111111111111111cdeeeeeeeeeeeeeeeeeeee",
  "hit": "card"
 },
 {
  "note": "32-hex md5 holding a test card",
  "text": "f4111111111111111fffffffffffffff",
  "hit": null
 },
 {
  "note": "64 digits, no letter: not a hash, the card rule still runs",
  "text": "4111111111111111000000000000000000000000000000000000000000000000",
  "hit": null
 },
 {
  "note": "16 digits, no letter, 32 long with zero padding: not a hash",
  "text": "0000000000000000 4111111111111111",
  "hit": "card"
 },
 {
  "note": "canonical UUID next to a test card",
  "text": "e3b0c442-98fc-1c14-9afb-f4c8996fb924 card 5555 5555 5555 4444",
  "hit": "card"
 },
 {
  "note": "canonical UUID alone",
  "text": "id 0f8fad5b-d9cb-469f-a165-70867728950e done",
  "hit": null
 },
 {
  "note": "Amex test card after a git sha in a commit line",
  "text": "commit 9fceb02d0ae598e95dc970b74767f19372d61af8 paid with 3782 822463 10005",
  "hit": "card"
 },
 {
  "note": "IBAN after a sha256",
  "text": "21b3bfb99d33f7acd72dfc1dde0475a531849272603166f46ff892b647974647 PT50 0002 0123 1234 5678 9015 4",
  "hit": "IBAN"
 },
 {
  "note": "NIF after a UUID",
  "text": "0f8fad5b-d9cb-469f-a165-70867728950e nif: 123456789",
  "hit": "ID number"
 },
 {
  "note": "#9610 letters form next to a test card",
  "text": "hlihbjbfbppdjjfnacdnidfchddegknlaljhokpinimgjhmmfkmffopibmknpnkmkn 4111111111111111",
  "hit": "card"
 }
]$cases$::jsonb;
  c jsonb; i int := 0; got text; total int := 0; nf int := 0; f text := '';
  tok text; n_bad int; n_card int;
begin
  for c in select * from jsonb_array_elements(v_cases) loop
    i := i + 1; total := total + 1;
    begin
      perform public.assert_no_sensitive(c ->> 'text');
      got := null;
    exception when sqlstate '22023' then got := sqlerrm;
    end;
    if (c -> 'hit' = 'null'::jsonb and got is not null)
       or (c -> 'hit' <> 'null'::jsonb and (got is null or position(c ->> 'hit' in got) = 0)) then
      nf := nf + 1; f := f || 'K' || i || ' ' || left(c ->> 'note', 50) || ' got ' || coalesce(got, 'pass') || '; ';
    end if;
  end loop;
  if i < 30 then nf := nf + 1; total := total + 1; f := f || 'K0 only ' || i || ' cases; '; end if;

  -- R1-R3 random tokens pass, R4 a test card next to one is refused
  for k in 1..3 loop
    total := total + 1; n_bad := 0;
    for j in 1..20000 loop
      tok := case k when 1 then md5(random()::text || j)
                    when 2 then encode(sha256(convert_to(random()::text || j, 'UTF8')), 'hex')
                    else gen_random_uuid()::text end;
      if tok !~ '[a-f]' then continue; end if;
      begin
        perform public.assert_no_sensitive(tok);
        perform public.assert_no_sensitive('{"plan_hash": "' || tok || '"}');
      exception when sqlstate '22023' then n_bad := n_bad + 1;
      end;
    end loop;
    if n_bad > 0 then nf := nf + 1; f := f || 'R' || k || ' ' || n_bad || ' tokens refused; '; end if;
  end loop;
  total := total + 1; n_card := 0;
  for j in 1..2000 loop
    tok := case when j % 2 = 0 then encode(sha256(convert_to(random()::text || j, 'UTF8')), 'hex') else gen_random_uuid()::text end;
    begin
      perform public.assert_no_sensitive(tok || ' ' || (array['4111111111111111', '5555555555554444', '4012888888881881', '378282246310005'])[1 + j % 4]);
    exception when sqlstate '22023' then n_card := n_card + 1;
    end;
  end loop;
  if n_card <> 2000 then nf := nf + 1; f := f || 'R4 ' || n_card || ' of 2000 cards refused; '; end if;

  -- P1-P3 shape
  total := total + 1;
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'assert_no_sensitive' and p.provolatile = 'i'
                    and coalesce(p.proconfig, '{}') @> array['search_path=""']) then
    nf := nf + 1; f := f || 'P1 not immutable with search_path; ';
  end if;
  total := total + 1;
  if has_function_privilege('authenticated', 'public.assert_no_sensitive(text)', 'execute')
     or has_function_privilege('anon', 'public.assert_no_sensitive(text)', 'execute') then
    nf := nf + 1; f := f || 'P2 executable by an API role; ';
  end if;
  total := total + 1;
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'items_before_write'
                    and p.prosrc ~ 'assert_no_sensitive' and p.prosrc ~ 'new\.ai') then
    nf := nf + 1; f := f || 'P3 items trigger no longer screens ai; ';
  end if;

  raise exception 'SELFTEST % of % passed (rolled back). Failures: %', total - nf, total, coalesce(nullif(f, ''), 'none');
end $do$;
