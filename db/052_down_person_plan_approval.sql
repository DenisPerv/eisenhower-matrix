-- db/052_down_person_plan_approval.sql: rollback of 052_person_plan_approval.sql. Drops the guard trigger, the RPC approve_plan and
-- the helpers plan_text, plan_hash_hl, plan_hash_canon and item_effective_mode. Approvals already written stay in items.ai: the
-- harness reads them as before (approve.js check accepts by person:<uuid>), but nothing stops a forged one any more, so roll back
-- only together with the board button. Idempotent. After it: 003, 011, the 012 policy block, then the selftests (930 then fails by design).

drop trigger if exists items_person_approval_guard on public.items;
drop function if exists public.items_person_approval_guard();
drop function if exists public.approve_plan(uuid, int);
drop function if exists public.item_effective_mode(uuid);
drop function if exists public.plan_hash_canon(text);
drop function if exists public.plan_hash_hl(text);
drop function if exists public.plan_text(text);
