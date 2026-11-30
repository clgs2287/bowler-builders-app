-- Run with ON_ERROR_STOP in an isolated PostgreSQL database after installing the
-- booking RPCs, cutoff, and Phase 4B SQL. All fixture writes are rolled back.
begin;

insert into public.schedule_events (id, sort_date, data)
select 'phase4b-test-' || fixture.style, d.today + fixture.day_offset, jsonb_build_object(
  'startDate',(d.today + fixture.day_offset)::text,
  'name','Trusted event',
  'publicInfo',jsonb_build_object('tournamentStyle', fixture.style, 'name','Trusted event','center','Trusted center'),
  'reservationSettings',jsonb_build_object('entriesOpen',true,'reservationLimit',1)
)
from (select (clock_timestamp() at time zone 'America/New_York')::date as today) d
cross join (values ('singles',1), ('doubles',1), ('trios',1), ('past',-1)) fixture(style,day_offset);

insert into public.reservations (id,tournament_id,name,email,data)
values ('phase4b-test-historical','phase4b-test-singles','Historical bowler','historical@example.invalid','{"status":"Waitlisted"}');
insert into auth.users (id) values ('41bb44b0-b991-4632-a481-9d22966cfe02');
insert into public.admin_profiles (user_id,role) values ('41bb44b0-b991-4632-a481-9d22966cfe02','admin');

set local role anon;
do $$
declare
  fixture record;
  booking jsonb;
  payload jsonb;
begin
  for fixture in select * from (values ('singles',1),('doubles',2),('trios',3)) f(style,size)
  loop
    for position in 1..2 loop
      payload := jsonb_build_object(
        'id','phase4b-test-' || fixture.style || position, 'tournamentKey','phase4b-test-' || fixture.style,
        'tournament','Untrusted name','name','Synthetic ' || position,
        'email',fixture.style || '@example.invalid'
      );
      if fixture.size > 1 then
        payload := payload || jsonb_build_object('members', (
          select jsonb_agg(jsonb_build_object('name','Synthetic ' || position || ' member ' || member))
          from generate_series(1, fixture.size) member
        ));
      end if;
      booking := public.create_reservation_with_email_handoff(payload);
      if booking->>'status' is distinct from (case when position = 1 then 'Registered' else 'Waitlisted' end)
         or length(booking->'emailHandoff'->>'token') is distinct from 64 then
        raise exception 'Booking workflow changed for % %: %', fixture.style, position, booking->>'status';
      end if;
      perform set_config('phase4b_test.' || fixture.style || '_' || position, (booking->'emailHandoff')::text, true);
    end loop;
  end loop;

  begin
    perform public.create_reservation_with_email_handoff('{"tournamentKey":"phase4b-test-past","name":"Past","email":"past@example.invalid"}');
    raise exception 'Past booking was accepted';
  exception when raise_exception then
    if sqlerrm <> 'Online reservations closed at 8:00 a.m. Eastern on the tournament date.' then raise; end if;
  end;
  if has_function_privilege(current_user,'public.claim_reservation_email(text,text,uuid,boolean)','EXECUTE')
     or has_schema_privilege(current_user,'reservation_email','USAGE') then
    raise exception 'Anonymous role can call the delivery claim or access its data';
  end if;
end;
$$;
reset role;

-- The old application continues to book using the existing API contract.
set local role anon;
do $$
declare
  booking jsonb;
begin
  booking := public.create_public_reservation('{"id":"phase4b-test-legacy-direct","tournamentKey":"phase4b-test-singles","name":"Legacy direct"}');
  if booking ? 'emailHandoff' or booking->>'status' is distinct from 'Waitlisted' then
    raise exception 'Legacy booking behavior changed';
  end if;
end;
$$;
reset role;

-- Simulate an outage while writing the handoff. The saved reservation must survive.
create function pg_temp.reject_email_handoff() returns trigger language plpgsql as $$
begin
  raise exception 'Synthetic handoff outage';
end;
$$;
create trigger phase4b_test_handoff_outage before insert on reservation_email.handoffs
for each row execute function pg_temp.reject_email_handoff();
set local role anon;
do $$
declare
  booking jsonb;
begin
  booking := public.create_reservation_with_email_handoff('{"id":"phase4b-test-handoff-outage","tournamentKey":"phase4b-test-singles","name":"Handoff outage"}');
  if booking ? 'emailHandoff' or booking->>'status' is distinct from 'Waitlisted' then
    raise exception 'The booking did not survive the handoff outage';
  end if;
end;
$$;
reset role;
drop trigger phase4b_test_handoff_outage on reservation_email.handoffs;

-- A Phase 3 booking pause must also block the new wrapper.
revoke execute on function public.create_public_reservation(jsonb) from anon;
set local role anon;
do $$
begin
  begin
    perform public.create_reservation_with_email_handoff('{"tournamentKey":"phase4b-test-singles","name":"Paused"}');
    raise exception 'The wrapper bypassed the existing booking pause';
  exception when insufficient_privilege then null;
  end;
end;
$$;
reset role;
grant execute on function public.create_public_reservation(jsonb) to anon;

set local role authenticated;
do $$
begin
  perform set_config('request.jwt.claim.sub','41bb44b0-b991-4632-a481-9d22966cfe03',true);
  begin
    perform public.reservation_email_copy_settings('phase4b-test-singles',array['blocked@example.invalid']);
    raise exception 'A non-administrator configured copies';
  exception when insufficient_privilege then null;
  end;
  perform set_config('request.jwt.claim.sub','41bb44b0-b991-4632-a481-9d22966cfe02',true);
  if public.reservation_email_copy_settings('phase4b-test-doubles',array['Director@example.invalid','director@example.invalid'])
     is distinct from 'director@example.invalid' then raise exception 'Copy routing was not normalized'; end if;
  if public.reservation_email_copy_settings('phase4b-test-trios',array[]::text[]) is distinct from '' then
    raise exception 'An empty tournament copy override was not saved';
  end if;
end;
$$;
reset role;

update reservation_email.handoffs set expires_at = clock_timestamp() - interval '1 second'
where reservation_id = (current_setting('phase4b_test.singles_2')::jsonb)->>'reservationId';

set local role service_role;
do $$
declare
  handoff jsonb;
  fixture record;
  claim jsonb;
  first_id text;
  first_token text;
  staff constant uuid := '41bb44b0-b991-4632-a481-9d22966cfe02';
begin
  for fixture in select * from (values ('singles',1),('doubles',2),('trios',3)) f(style,size)
  loop
    for position in 1..2 loop
      handoff := current_setting('phase4b_test.' || fixture.style || '_' || position)::jsonb;
      first_id := handoff->>'reservationId';
      first_token := handoff->>'token';
      claim := public.claim_reservation_email(first_id,repeat('c',64),null,false);
      if claim->>'state' is distinct from 'denied' then raise exception 'Wrong token accepted'; end if;
      claim := public.claim_reservation_email(first_id,first_token,null,false);
      if fixture.style = 'singles' and position = 2 then
        if claim->>'state' is distinct from 'denied' then raise exception 'Expired token accepted'; end if;
        continue;
      end if;
      if claim->>'state' is distinct from 'claimed' or claim->'tournament'->>'name' is distinct from 'Trusted event'
         or claim->'reservation'->>'status' is distinct from (case when position = 1 then 'Registered' else 'Waitlisted' end)
         or jsonb_array_length(claim->'reservation'->'members') is distinct from fixture.size then
        raise exception 'Wrong claim payload for % %: %', fixture.style, position, claim->>'state';
      end if;
      if fixture.style = 'doubles' and claim->>'copyRecipients' is distinct from 'director@example.invalid' then
        raise exception 'The tournament copy override was not used';
      end if;
      perform public.finish_reservation_email((claim->>'attemptId')::uuid, 'entrant','accepted');
      perform public.finish_reservation_email((claim->>'attemptId')::uuid, 'copy','unknown');
      perform public.finish_reservation_email((claim->>'attemptId')::uuid, 'copy','rejected');
      claim := public.claim_reservation_email(first_id,first_token,null,false);
      if claim->>'state' is distinct from 'existing' or claim->>'entrant' is distinct from 'accepted'
         or claim->>'copy' is distinct from 'unknown' then raise exception 'Initial delivery was reclaimed or overwritten'; end if;
      if public.claim_reservation_email(first_id,null,staff,false)->>'state' is distinct from 'cooldown' then
        raise exception 'Administrator cooldown did not apply';
      end if;
    end loop;
  end loop;

  if public.claim_reservation_email('phase4b-test-historical',null,'41bb44b0-b991-4632-a481-9d22966cfe03',false)->>'state' is distinct from 'denied' then
    raise exception 'Non-administrator claimed an historical send';
  end if;
  if public.claim_reservation_email('phase4b-test-historical',null,staff,false)->>'state' is distinct from 'claimed' then
    raise exception 'Administrator could not deliberately send an historical confirmation';
  end if;
end;
$$;
reset role;

update reservation_email.attempts set created_at = clock_timestamp() - interval '3 minutes' where kind = 'initial';
set local role service_role;
do $$
declare
  id text := current_setting('phase4b_test.doubles_1')::jsonb->>'reservationId';
  staff constant uuid := '41bb44b0-b991-4632-a481-9d22966cfe02';
  result jsonb;
begin
  if public.claim_reservation_email(id,null,staff,false)->>'state' is distinct from 'uncertain' then
    raise exception 'An unacknowledged ambiguous result authorized delivery';
  end if;
  result := public.claim_reservation_email(id,null,staff,true);
  if result->>'state' is distinct from 'claimed' or result->>'entrant' is distinct from 'skipped'
     or result->>'copy' is distinct from 'pending' then raise exception 'Wrong partial retry scope'; end if;
end;
$$;
reset role;

do $$
begin
  if (select count(*) from public.reservations where id like 'phase4b-test-%') <> 15 then
    raise exception 'Booking records changed during delivery and resend testing';
  end if;
end;
$$;
rollback;
