-- db/049_down_device_binding.sql: rollback of 049_device_binding.sql. harness_is_writer gets its 031 body back (writer login
-- only), the binding helpers are dropped and the machine columns go (their values are lost). Idempotent. After it: 003, 011,
-- the 012 policy block, 031, 035, 036, 038, 050, 051 if applied, and the selftests (927 then fails by design).

create or replace function public.harness_is_writer(p_device text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.harness_devices d where d.device = p_device and d.writer_id = auth.uid())
$$;
revoke all on function public.harness_is_writer(text) from public, anon, authenticated;

drop function if exists public.harness_machine_refused(text);
drop function if exists public.harness_reset_machine(text);
drop function if exists public.harness_caller_machine();

alter table public.harness_devices drop column if exists machine_refused_n;
alter table public.harness_devices drop column if exists machine_refused_at;
alter table public.harness_devices drop column if exists machine_refused;
alter table public.harness_devices drop column if exists machine_bound_at;
alter table public.harness_devices drop column if exists machine_id;
