-- db/054_down_preferences_merge.sql: rollback of 054_preferences_merge.sql. Drops merge_preferences; no row is touched. The board and
-- the phone app then fall back to read, merge, write (no key dropped, but two writers at the same moment can race). Idempotent.
-- After it: 003, 011, the 012 policy block, then the selftests (932 then fails by design).

drop function if exists public.merge_preferences(text, jsonb, text[]);
