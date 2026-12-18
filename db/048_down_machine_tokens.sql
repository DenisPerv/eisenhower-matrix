-- db/048_down_machine_tokens.sql: rollback of 048_machine_tokens.sql. Restores the 002 body of assert_no_sensitive (no machine
-- token rule): a hex hash or UUID holding a Luhn-valid card-like run is refused again. Rows written while 048 was live stay.
-- Idempotent. After it: 003, 011, the 012 policy block, then the selftests (926 then fails by design: its token cases refuse).

create or replace function public.assert_no_sensitive(p_text text) returns void
language plpgsql immutable set search_path = '' as $$
declare t text; m text[];
begin
  if p_text is null then return; end if;
  t := regexp_replace(p_text, 'https?://[^[:space:]]+', ' ', 'gi');      -- ids inside links are not card numbers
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
