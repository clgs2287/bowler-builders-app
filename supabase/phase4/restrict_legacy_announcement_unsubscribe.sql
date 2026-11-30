-- Run only after validating and routing the signed HTTP handler to Phase 4C.
-- The existing rows and admin read privileges are untouched.
begin;
set local lock_timeout = '5s';

revoke all on function public.unsubscribe_announcement_email(text)
  from public, anon, authenticated, service_role, bb_announcement_unsubscribe_writer;

do $grants$
declare
  legacy_oid regprocedure := 'public.unsubscribe_announcement_email(text)'::regprocedure;
begin
  if exists (
    select 1 from pg_proc p
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
    where p.oid = legacy_oid and acl.grantee <> p.proowner and acl.privilege_type = 'EXECUTE'
  ) or has_function_privilege('anon', legacy_oid, 'EXECUTE')
    or has_function_privilege('authenticated', legacy_oid, 'EXECUTE')
    or has_function_privilege('service_role', legacy_oid, 'EXECUTE')
    or has_function_privilege('bb_announcement_unsubscribe_writer', legacy_oid, 'EXECUTE') then
    raise exception 'Unexpected explicit or inherited legacy unsubscribe grants.';
  end if;
end;
$grants$;

notify pgrst, 'reload schema';
commit;
