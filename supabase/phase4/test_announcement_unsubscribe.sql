-- Synthetic local regression. Run after both migrations with ON_ERROR_STOP.
begin;

insert into public.announcement_unsubscribes (email) values ('existing-optout@example.invalid');
insert into public.announcement_suppressed_emails (email, reason)
values ('existing-suppressed@example.invalid', 'synthetic baseline');

set local role anon;
do $$
begin
  begin
    perform public.unsubscribe_announcement_email('denied@example.invalid');
    raise exception 'Anonymous legacy write was allowed';
  exception when insufficient_privilege then null; end;
  begin
    perform announcement_unsubscribe.write_suppression('denied@example.invalid');
    raise exception 'Anonymous restricted write was allowed';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.announcement_unsubscribes(email) values ('denied@example.invalid');
    raise exception 'Anonymous direct write was allowed';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;

set local role authenticated;
do $$
begin
  begin
    perform public.unsubscribe_announcement_email('denied@example.invalid');
    raise exception 'Authenticated legacy write was allowed';
  exception when insufficient_privilege then null; end;
  begin
    perform announcement_unsubscribe.write_suppression('denied@example.invalid');
    raise exception 'Authenticated restricted write was allowed';
  exception when insufficient_privilege then null; end;
end;
$$;
reset role;

set local role bb_announcement_unsubscribe_writer;
do $$
begin
  perform announcement_unsubscribe.write_suppression('  NEW-OPTOUT@example.invalid ');
  perform announcement_unsubscribe.write_suppression('new-optout@example.invalid');
  begin
    perform public.unsubscribe_announcement_email('denied@example.invalid');
    raise exception 'Writer could call the legacy function';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.announcement_unsubscribes(email) values ('denied@example.invalid');
    raise exception 'Writer could insert directly into the table';
  exception when insufficient_privilege then null; end;
  begin
    perform email from public.announcement_unsubscribes limit 1;
    raise exception 'Writer could read unsubscribe addresses';
  exception when insufficient_privilege then null; end;
  begin
    perform announcement_unsubscribe.write_suppression('malformed');
    raise exception 'Writer accepted an invalid address';
  exception when invalid_parameter_value then null; end;
end;
$$;
reset role;

do $$
begin
  if (select count(*) from public.announcement_unsubscribes
      where email in ('existing-optout@example.invalid','new-optout@example.invalid')) <> 2
     or exists (select 1 from public.announcement_unsubscribes where email='denied@example.invalid')
     or not exists (select 1 from public.announcement_suppressed_emails
        where email='existing-suppressed@example.invalid' and reason='synthetic baseline') then
    raise exception 'Unexpected suppression record state';
  end if;
end;
$$;
rollback;
