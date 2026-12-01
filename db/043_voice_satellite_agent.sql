-- TasksDashboardDB 043: the voice server's own agent login (HomeOS-VoiceSatellites, a standalone product).
-- The login itself is made by an admin with HomeOS `tasksdb.js add-login --agent` (allowlist row + nonce, db/012):
-- handle_new_user gives it a random u-xxxxxxxx handle, kind agent, household. This file names it and gives it its lists:
--   * handle voice-satellite, display name "Voice satellite";
--   * editor on HomeOS - Generic (slug homeos-tasks) and Reminders (slug reminders): the only lists the voice commands write;
--   * a test list _voicesat-test (owner maksym, voice-satellite editor) for the server's live tests; a leading "_" keeps it
--     out of bot scopes (017) like the other test lists.
-- The login is found by its address pattern "+voice-satellite@", so no email is committed. Re-runnable.

update public.profiles
   set handle = 'voice-satellite', display_name = 'Voice satellite'
 where kind = 'agent' and email ilike '%+voice-satellite@%' and handle <> 'voice-satellite';

insert into public.lists (slug, name, default_category, owner_id, created_by, sort)
select '_voicesat-test', 'Voice satellite test', 'task', m.id, m.id, 900
  from public.profiles m
 where m.handle = 'maksym'
   and not exists (select 1 from public.lists where slug = '_voicesat-test');

insert into public.list_members (list_id, profile_id, role, added_by)
select l.id, m.id, 'owner', m.id
  from public.lists l, public.profiles m
 where l.slug = '_voicesat-test' and m.handle = 'maksym'
on conflict (list_id, profile_id) do nothing;

insert into public.list_members (list_id, profile_id, role, added_by)
select l.id, v.id, 'editor', l.owner_id
  from public.lists l, public.profiles v
 where v.handle = 'voice-satellite' and l.slug in ('homeos-tasks', 'reminders', '_voicesat-test') and l.archived_at is null
on conflict (list_id, profile_id) do update set role = 'editor';

do $$ begin
  if (select count(*) from public.list_members m join public.profiles p on p.id = m.profile_id
       join public.lists l on l.id = m.list_id
      where p.handle = 'voice-satellite' and m.role = 'editor'
        and l.slug in ('homeos-tasks', 'reminders', '_voicesat-test')) <> 3 then
    raise exception '043 check failed: voice-satellite is not editor on its 3 lists';
  end if;
end $$;
