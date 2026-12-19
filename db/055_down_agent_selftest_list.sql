-- db/055_down_agent_selftest_list.sql: rollback of 055_agent_selftest_list.sql. Drops the function: homeos-agent can no longer open or
-- close _selftest, so `tools/tasksdb.js test-list` needs Maksym's login again (TASKSDB_MAKSYM_* on the device). Idempotent.
-- The _selftest list and its members stay as they are. After it: the selftests (933 then fails by design).

drop function if exists public.agent_selftest_list(text);
