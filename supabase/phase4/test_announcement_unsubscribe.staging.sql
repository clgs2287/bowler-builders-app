-- Run only against a disposable staging-shaped database after the staging migration.
begin;

insert into auth.users (id) values
  ('4c000000-0000-4000-8000-000000000001'),
  ('4c000000-0000-4000-8000-000000000002');
insert into public.admin_profiles (user_id, email, role)
values ('4c000000-0000-4000-8000-000000000001', 'phase4c-admin@example.invalid', 'owner');
insert into public.schedule_events (id, data) values ('synthetic-phase4c-event', '{"name":"Synthetic event"}');
insert into public.reservations (id, tournament_id, name, email)
values ('synthetic-phase4c-reservation', 'synthetic-phase4c-event', 'Synthetic bowler', 'phase4c-reservation@example.invalid');
insert into public.announcement_unsubscribes (email) values ('phase4c-existing@example.invalid');
insert into public.announcement_suppressed_emails (email, reason)
values ('phase4c-existing-suppressed@example.invalid', 'synthetic baseline');

set local role anon;
do $public$
begin
  if public.is_admin()
     or exists (select 1 from public.my_admin_profile())
     or not exists (select 1 from public.schedule_events where id = 'synthetic-phase4c-event')
     or not has_function_privilege(current_user, 'public.create_reservation_with_email_handoff(jsonb)', 'EXECUTE') then
    raise exception 'Anonymous behavior changed';
  end if;
  begin
    perform announcement_unsubscribe.write_suppression('phase4c-denied@example.invalid');
    raise exception 'Anonymous writer access was allowed';
  exception when insufficient_privilege then null; end;
end;
$public$;
reset role;

set local role authenticated;
select set_config('request.jwt.claim.sub', '4c000000-0000-4000-8000-000000000002', true);
do $non_admin$
begin
  if public.is_admin()
     or exists (select 1 from public.my_admin_profile())
     or exists (select 1 from public.reservations where id = 'synthetic-phase4c-reservation') then
    raise exception 'Non-administrator access changed';
  end if;
  begin
    insert into public.app_settings(id, value) values ('synthetic-phase4c-denied', '{}');
    raise exception 'Non-administrator settings write was allowed';
  exception when insufficient_privilege then null; end;
end;
$non_admin$;

select set_config('request.jwt.claim.sub', '4c000000-0000-4000-8000-000000000001', true);
do $admin$
begin
  if not public.is_admin()
     or not exists (select 1 from public.my_admin_profile() where role = 'owner')
     or not exists (select 1 from public.admin_profiles where user_id = auth.uid())
     or not exists (select 1 from public.reservations where id = 'synthetic-phase4c-reservation')
     or not exists (select 1 from public.announcement_unsubscribes where email = 'phase4c-existing@example.invalid') then
    raise exception 'Administrator profile or RLS read access changed';
  end if;
  insert into public.app_settings(id, value) values ('synthetic-phase4c-admin', '{}');
  if not exists (select 1 from public.app_settings where id = 'synthetic-phase4c-admin') then
    raise exception 'Administrator settings write failed';
  end if;
  insert into storage.objects(bucket_id, name) values ('tournament-images', 'phase4c-synthetic');
  update storage.objects set name = 'phase4c-synthetic-edited' where name = 'phase4c-synthetic';
  delete from storage.objects where name = 'phase4c-synthetic-edited';
  if not found then raise exception 'Administrator Storage RLS write path failed'; end if;
end;
$admin$;
reset role;

set local role bb_announcement_unsubscribe_writer;
do $writer$
begin
  if has_function_privilege(current_user, 'public.is_admin()', 'EXECUTE')
     or has_function_privilege(current_user, 'public.my_admin_profile()', 'EXECUTE') then
    raise exception 'Writer inherited a staging admin helper';
  end if;
  begin
    perform 1 from public.reservations limit 1;
    raise exception 'Writer could read reservations';
  exception when insufficient_privilege then null; end;
  begin
    perform 1 from public.admin_profiles limit 1;
    raise exception 'Writer could read administrator records';
  exception when insufficient_privilege then null; end;
  begin
    update public.schedule_events set data = '{}' where id = 'synthetic-phase4c-event';
    raise exception 'Writer could update the schedule';
  exception when insufficient_privilege then null; end;
  perform announcement_unsubscribe.write_suppression('phase4c-synthetic@example.invalid');
  perform announcement_unsubscribe.write_suppression('phase4c-synthetic@example.invalid');
end;
$writer$;
reset role;

do $verify$
begin
  if to_regprocedure('public.unsubscribe_announcement_email(text)') is not null
     or (select count(*) from public.announcement_unsubscribes
         where email in ('phase4c-existing@example.invalid','phase4c-synthetic@example.invalid')) <> 2
     or not exists (select 1 from public.announcement_suppressed_emails
        where email = 'phase4c-existing-suppressed@example.invalid' and reason = 'synthetic baseline') then
    raise exception 'Legacy absence, idempotency, or suppression preservation failed';
  end if;
end;
$verify$;
rollback;
