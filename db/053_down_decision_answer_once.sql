-- db/053_down_decision_answer_once.sql: rollback of 053_decision_answer_once.sql. Drops the trigger and its function: a second answer
-- silently replaces the first again. Idempotent. After it: 003, 011, the 012 policy block, then the selftests (931 then fails by design).

drop trigger if exists items_decision_answer_once on public.items;
drop function if exists public.items_decision_answer_once();
