-- db/049_device_binding.sql: each harness device row is bound to one PC by its machine id (HomeOS harness wave 3, A4 v2,
-- Maksym 2026-12-19: one shared agent login, "Hardware ID вроде подходит"). Both PCs keep signing in as the one homeos-agent
-- login; what tells them apart is the machine:
--   * the publisher sends header x-harness-machine: sha256("homeos-harness:" + the PC's Windows MachineGuid), 64 hex characters
--     (HomeOS HomeOS-TasksBoardHarness/lib/machine-id.js; the GUID itself never leaves the PC);
--   * harness_is_writer(p_device) (031's check, used by push, beat, take, done, recover, sweep, config publish) still needs the
--     device's writer login, and now also the machine: the first write that carries a machine id binds the row to it
--     (machine_id, machine_bound_at); after that a write with another machine id, or none, is refused with errcode PT423
--     (HTTP 423, "bound to another machine"). A row with no binding and a call with no header work as before, so an old
--     publisher keeps working until the row is bound;
--   * harness_machine_refused(p_device): the writer records a refusal it got (the refused call rolled back, so the database
--     cannot keep it itself): machine_refused (the id it sent), machine_refused_at, machine_refused_n;
--   * harness_reset_machine(p_device): the device's owner, a person (never an agent login), clears the binding, e.g. after a
--     Windows reinstall; the next write binds again.
-- What it catches: a copied .env or a device name set on the wrong PC. What it does not: a PC that sends another PC's id on
-- purpose (Maksym accepted that risk for two home PCs, 2026-12-19).
-- The machine columns are not granted to authenticated: the page never reads them.
-- Admin SQL only. 031 re-creates harness_is_writer without the machine check: re-run this file after re-running 031.
-- Rollback: 049_down_device_binding.sql. Selftest: 927_selftest_device_binding.sql.

alter table public.harness_devices add column if not exists machine_id text check (machine_id is null or machine_id ~ '^[0-9a-f]{64}$');
alter table public.harness_devices add column if not exists machine_bound_at timestamptz;
alter table public.harness_devices add column if not exists machine_refused text check (machine_refused is null or machine_refused ~ '^[0-9a-f]{64}$');
alter table public.harness_devices add column if not exists machine_refused_at timestamptz;
alter table public.harness_devices add column if not exists machine_refused_n int not null default 0;

-- the machine id of this request (header x-harness-machine), lower case, or null; a malformed one is an error
create or replace function public.harness_caller_machine() returns text
language plpgsql stable set search_path = '' as $$
declare h text := nullif(current_setting('request.headers', true), ''); m text;
begin
  if h is null then return null; end if;
  m := lower(nullif(btrim(h::json ->> 'x-harness-machine'), ''));
  if m is null then return null; end if;
  if m !~ '^[0-9a-f]{64}$' then raise exception 'x-harness-machine is not a machine id' using errcode = '22023'; end if;
  return m;
end $$;

create or replace function public.harness_is_writer(p_device text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare d public.harness_devices; m text := public.harness_caller_machine();
begin
  select * into d from public.harness_devices where device = p_device;
  if not found or d.writer_id is distinct from auth.uid() then return false; end if;
  if d.machine_id is null then
    if m is not null and current_setting('transaction_read_only', true) is distinct from 'on' then
      update public.harness_devices set machine_id = m, machine_bound_at = now() where device = p_device and machine_id is null;
    end if;
    return true;
  end if;
  if m is distinct from d.machine_id then
    raise exception 'device % is bound to another machine (its owner can reset it: harness_reset_machine)', p_device
      using errcode = 'PT423', hint = 'machine-binding';
  end if;
  return true;
end $$;

-- the writer login records a refusal it got (the refused call itself rolled back)
create or replace function public.harness_machine_refused(p_device text) returns int
language plpgsql security definer set search_path = '' as $$
declare m text := public.harness_caller_machine(); n int;
begin
  if not exists (select 1 from public.harness_devices d where d.device = p_device and d.writer_id = auth.uid()) then
    raise exception 'not the writer of this device' using errcode = '42501';
  end if;
  update public.harness_devices
     set machine_refused = m, machine_refused_at = now(), machine_refused_n = machine_refused_n + 1
   where device = p_device and machine_id is not null and m is distinct from machine_id
  returning machine_refused_n into n;
  return coalesce(n, 0);
end $$;

-- the device's owner (a person) clears the binding; returns whether a binding was cleared
create or replace function public.harness_reset_machine(p_device text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); n int;
begin
  if me is null or exists (select 1 from public.profiles p where p.id = me and p.kind = 'agent') then
    raise exception 'people only' using errcode = '42501';
  end if;
  if not exists (select 1 from public.harness_devices d where d.device = p_device and d.owner_id = me) then
    raise exception 'not the owner of this device' using errcode = '42501';
  end if;
  update public.harness_devices
     set machine_id = null, machine_bound_at = null, machine_refused = null, machine_refused_at = null, machine_refused_n = 0
   where device = p_device and machine_id is not null;
  get diagnostics n = row_count;
  return n > 0;
end $$;

revoke all on function public.harness_caller_machine(), public.harness_is_writer(text) from public, anon, authenticated;
revoke all on function public.harness_machine_refused(text), public.harness_reset_machine(text) from public, anon;
grant execute on function public.harness_machine_refused(text), public.harness_reset_machine(text) to authenticated;
