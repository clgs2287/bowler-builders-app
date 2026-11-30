-- Emergency database-side pause for Phase 4B delivery. Keeps bookings and all
-- handoff, routing, and delivery records. Does not touch the current booking grants.
begin;
set local lock_timeout = '5s';
revoke execute on function public.claim_reservation_email(text,text,uuid,boolean) from service_role;
-- Leave finish permission for delivery already in flight.
notify pgrst, 'reload schema';
commit;

-- After investigation, verify the intended application and email guard, review
-- ambiguous or pending attempts with the provider history, and separately approve
-- restoring the service_role EXECUTE grant on claim_reservation_email.
-- Never clear claims to retry mail. Resume using the authenticated staff action.
