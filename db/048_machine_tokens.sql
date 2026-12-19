-- db/048_machine_tokens.sql: assert_no_sensitive skips bounded machine tokens (HomeOS harness wave 3, W3-0, ask-first A2,
-- 2026-12-18). A plan hash (sha256 hex) written into items.ai held the Luhn-valid digit run 531849272603166 between two letters,
-- so the card rule refused the approval of HomeOS task #9610 (22023 "looks like a card number"); about 0.22% of sha256 hex values
-- and 0.115% of git shas trip it. Now, after links are blanked and before the card, IBAN and ID rules, the function blanks:
--   * a lowercase hex token of exactly 32, 40 or 64 characters holding at least one a-f (md5, sha1 / git sha, sha256);
--   * a canonical UUID 8-4-4-4-12 (lowercase hex);
-- each bounded on both sides by (?<![0-9A-Za-z]) ... (?![0-9A-Za-z]), so a longer or glued hex run, upper case, or a token
-- inside a word is still screened as before. The letters form of a hash ("hl...", lib/hashform.js) needs no rule: it has no digit.
-- Same signature and body otherwise, so all seven callers share it (010 items_before_write, 010 and 012 list and tag names,
-- 027 agent lists, 032 list briefs and precedents). The JS twin is sensitiveCheck in HomeOS scripts/lib/tasksdb.js and
-- HomeOS-TasksBoardHarness/lib/tasksdb.js; the shared cases are HomeOS-TasksBoardHarness/test/fixtures/sensitive-cases.json,
-- embedded in 926_selftest_machine_tokens.sql. Re-run this file after re-running 002 (002 restores the old body).
-- Rollback: 048_down_machine_tokens.sql. Selftest: 926_selftest_machine_tokens.sql. Re-runnable.

create or replace function public.assert_no_sensitive(p_text text) returns void
language plpgsql immutable set search_path = '' as $$
declare t text; m text[];
begin
  if p_text is null then return; end if;
  t := regexp_replace(p_text, 'https?://[^[:space:]]+', ' ', 'gi');      -- ids inside links are not card numbers
  -- bounded machine tokens are not card numbers either (048): hex hashes of 32, 40 or 64 holding a letter, canonical UUIDs
  t := regexp_replace(t,
      '(?<![0-9A-Za-z])(?:(?=[0-9]*[a-f])(?:[0-9a-f]{64}|[0-9a-f]{40}|[0-9a-f]{32})|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9A-Za-z])',
      ' ', 'g');
  -- a standalone 13-19 digit token with a card prefix (2-6), or a formatted 4-4-4-4 / Amex 4-6-5 group
  for m in select regexp_matches(t,
      '(?<![0-9])([2-6][0-9]{12,18}|[2-6][0-9]{3}(?:[ -][0-9]{4}){3}|3[47][0-9]{2}[ -][0-9]{6}[ -][0-9]{5})(?![0-9])', 'g') loop
    if public.luhn_ok(regexp_replace(m[1], '\D', '', 'g')) then
      raise exception 'sensitive data: looks like a card number' using errcode = '22023';
    end if;
  end loop;
  if t ~ '\m[A-Z]{2}[0-9]{2}( ?[A-Z0-9]{4}){3,7}( ?[A-Z0-9]{1,4})?\M' then
    raise exception 'sensitive data: looks like an IBAN' using errcode = '22023';
  end if;
  if t ~* '\m(nif|niss|nipc|passport|passaporte|cart[aã]o de cidad[aã]o|citizen card|id card|id number)\s*(no\.?|n\.?º|number|#|:)?\s*[a-z]{0,2}[0-9]{6,}' then
    raise exception 'sensitive data: looks like an ID number' using errcode = '22023';
  end if;
end $$;

-- create or replace keeps the function's grants (003 revokes it from authenticated; 900 #27 checks it).
