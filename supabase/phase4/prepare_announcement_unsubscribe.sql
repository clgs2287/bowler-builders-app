-- Prepare the restricted writer before replacing the deployed handler.
-- Provision the role password separately. This script creates no login credential.
begin;
set local lock_timeout = '5s';

do $preflight$
begin
  if to_regclass('public.announcement_unsubscribes') is null
     or to_regprocedure('public.unsubscribe_announcement_email(text)') is null then
    raise exception 'Expected the existing announcement unsubscribe table and function.';
  end if;
end;
$preflight$;

create role bb_announcement_unsubscribe_writer
  nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;

create schema announcement_unsubscribe;
revoke all on schema announcement_unsubscribe from public, anon, authenticated, service_role;
grant usage on schema announcement_unsubscribe to bb_announcement_unsubscribe_writer;

create function announcement_unsubscribe.write_suppression(target_email text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_email text := lower(trim(target_email));
begin
  if normalized_email is null or length(normalized_email) > 254
     or normalized_email !~ '^[^[:space:]@,;<>]+@[a-z0-9.-]+[.][a-z0-9-]+$' then
    raise exception 'Invalid announcement unsubscribe address.' using errcode = '22023';
  end if;
  insert into public.announcement_unsubscribes (email)
    values (normalized_email)
    on conflict (email) do nothing;
end;
$$;

revoke all on function announcement_unsubscribe.write_suppression(text)
  from public, anon, authenticated, service_role;
grant execute on function announcement_unsubscribe.write_suppression(text)
  to bb_announcement_unsubscribe_writer;

-- Fail before provisioning if the new role can access private tables through PUBLIC.
do $grants$
begin
  if has_table_privilege('bb_announcement_unsubscribe_writer', 'public.announcement_unsubscribes',
       'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     or has_table_privilege('bb_announcement_unsubscribe_writer', 'public.announcement_suppressed_emails',
       'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     or has_table_privilege('bb_announcement_unsubscribe_writer', 'public.reservations',
       'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     or has_function_privilege('anon', 'announcement_unsubscribe.write_suppression(text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'announcement_unsubscribe.write_suppression(text)', 'EXECUTE')
     or has_function_privilege('service_role', 'announcement_unsubscribe.write_suppression(text)', 'EXECUTE') then
    raise exception 'Unexpected effective unsubscribe permissions.';
  end if;
end;
$grants$;

commit;
