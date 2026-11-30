-- Staging only. Reviewed against its absent legacy RPC and existing direct helper grants.
-- Keep prepare_announcement_unsubscribe.sql unchanged for production review.
begin;
set local lock_timeout = '5s';

do $preflight$
begin
  if to_regclass('public.announcement_unsubscribes') is null
     or to_regclass('public.announcement_suppressed_emails') is null
     or to_regprocedure('public.unsubscribe_announcement_email(text)') is not null then
    raise exception 'Expected staging suppression tables and an absent legacy RPC.';
  end if;
end;
$preflight$;

-- Preserve the audited direct grants. Abort if staging's helper ACLs have drifted.
do $helper_grants$
begin
  if exists (
    select 1
    from (values ('public.is_admin()'::regprocedure), ('public.my_admin_profile()'::regprocedure)) as helpers(routine)
    cross join (values ('anon'), ('authenticated'), ('service_role')) as callers(role_name)
    where not exists (
      select 1 from pg_proc p
      cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
      where p.oid = helpers.routine
        and acl.grantee = callers.role_name::regrole::oid
        and acl.privilege_type = 'EXECUTE'
    )
  ) then
    raise exception 'Expected direct staging admin-helper grants have changed.';
  end if;
end;
$helper_grants$;

revoke execute on function public.is_admin(), public.my_admin_profile() from public;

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

-- Gate login provisioning on effective privileges, including inherited PUBLIC.
do $staging_isolation$
declare
  writer constant name := 'bb_announcement_unsubscribe_writer';
  writer_function constant regprocedure := 'announcement_unsubscribe.write_suppression(text)'::regprocedure;
  audited_schemas constant text[] := array['public','auth','storage','vault','reservation_email','announcement_unsubscribe'];
begin
  if to_regprocedure('public.unsubscribe_announcement_email(text)') is not null then
    raise exception 'Legacy unsubscribe RPC appeared during staging migration.';
  end if;

  if exists (
    select 1 from pg_proc p
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
    where p.oid in ('public.is_admin()'::regprocedure, 'public.my_admin_profile()'::regprocedure)
      and acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
  ) then
    raise exception 'Unexpected PUBLIC execution remains on a staging admin helper.';
  end if;

  if exists (
    select 1
    from (values ('public.is_admin()'::regprocedure), ('public.my_admin_profile()'::regprocedure)) as helpers(routine)
    cross join (values ('anon'), ('authenticated'), ('service_role')) as callers(role_name)
    where not has_function_privilege(callers.role_name, helpers.routine, 'EXECUTE')
  ) or not has_function_privilege(writer, writer_function, 'EXECUTE') then
    raise exception 'An expected caller lost staging execution privileges.';
  end if;

  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = any(audited_schemas) and p.prosecdef and p.oid <> writer_function
      and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
      and has_schema_privilege(writer, n.oid, 'USAGE')
      and has_function_privilege(writer, p.oid, 'EXECUTE')
  ) then
    raise exception 'Staging writer inherits execution of another privileged application routine.';
  end if;

  if exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = any(audited_schemas) and c.relkind in ('r','p','v','m','f')
      and has_schema_privilege(writer, n.oid, 'USAGE')
      and (
        has_table_privilege(writer, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        or has_any_column_privilege(writer, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
      )
  ) then
    raise exception 'Staging writer inherits direct application table or column access.';
  end if;
end;
$staging_isolation$;

commit;
