-- Apply before deploying the Phase 4B application. Existing booking RPCs remain unchanged.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '120s';

do $$
begin
  if to_regprocedure('public.create_public_reservation(jsonb)') is null
     or to_regprocedure('public.create_public_team_reservation(jsonb)') is null
     or to_regprocedure('public.assert_public_reservation_window(jsonb,date,jsonb,text,timestamptz)') is null then
    raise exception 'The reviewed single, team, and cutoff booking functions are required.';
  end if;
end;
$$;

create schema reservation_email;
revoke all on schema reservation_email from public, anon, authenticated, service_role;

create table reservation_email.handoffs (
  reservation_id text primary key,
  member_ids text[] not null,
  booking_created_at timestamptz not null,
  token_hash bytea not null unique,
  expires_at timestamptz not null
);

create index reservation_email_handoff_members on reservation_email.handoffs using gin (member_ids);

create table reservation_email.copy_settings (
  tournament_id text primary key,
  recipients text[] not null
);

create table reservation_email.attempts (
  id uuid primary key default gen_random_uuid(),
  reservation_id text not null,
  kind text not null check (kind in ('initial', 'resend')),
  requested_by uuid,
  recipient_key bytea not null,
  created_at timestamptz not null default clock_timestamp(),
  entrant text not null check (entrant in ('pending','accepted','rejected','unknown','skipped')),
  copy text not null check (copy in ('pending','accepted','rejected','unknown','skipped'))
);
create unique index reservation_email_initial_once on reservation_email.attempts (reservation_id) where kind = 'initial';
create index reservation_email_attempt_history on reservation_email.attempts (reservation_id, created_at desc);
create index reservation_email_recipient_rate on reservation_email.attempts (recipient_key, created_at) where kind = 'initial';
create index reservation_email_admin_rate on reservation_email.attempts (requested_by, created_at) where kind = 'resend';

create function public.create_reservation_with_email_handoff(payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  saved jsonb;
  member_ids text[];
  token text;
  booking_created_at timestamptz;
  caller_role text := current_setting('role', true);
begin
  if jsonb_typeof(payload) is distinct from 'object' or octet_length(payload::text) > 16384 then
    raise exception 'Invalid reservation details.';
  end if;
  -- These properties are assigned by the booking RPCs or reserved for the handoff.
  payload := payload - array['emailHandoff','reservationRows','reservationGroupId',
    'reservationGroupSize','reservationMemberIndex','submittedBy'];
  if caller_role is null or caller_role not in ('anon','authenticated') or not has_function_privilege(
    caller_role, case when payload ? 'members' then 'public.create_public_team_reservation(jsonb)'
      else 'public.create_public_reservation(jsonb)' end, 'EXECUTE'
  ) then
    raise insufficient_privilege using message = 'Online reservations are unavailable.';
  end if;
  if payload ? 'members' then
    saved := public.create_public_team_reservation(payload);
  else
    saved := public.create_public_reservation(payload);
  end if;

  -- A handoff failure must not unwind a successfully saved registration.
  begin
    if saved ? 'reservationRows' then
      select array_agg(member.value->>'id' order by member.position) into member_ids
      from jsonb_array_elements(saved->'reservationRows') with ordinality as member(value, position);
    else
      member_ids := array[saved->>'id'];
    end if;
    token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
    select r.created_at into strict booking_created_at from public.reservations r where r.id = member_ids[1];
    insert into reservation_email.handoffs (reservation_id, member_ids, booking_created_at, token_hash, expires_at)
    values (member_ids[1], member_ids, booking_created_at, sha256(convert_to(token, 'UTF8')), clock_timestamp() + interval '15 minutes');
    return saved || jsonb_build_object('emailHandoff', jsonb_build_object('reservationId', member_ids[1], 'token', token));
  exception when others then
    raise log 'Reservation email handoff creation failed (%).', sqlstate;
    return saved;
  end;
end;
$$;
revoke all on function public.create_reservation_with_email_handoff(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.create_reservation_with_email_handoff(jsonb) to anon, authenticated;

-- An empty saved override disables tournament copies while preserving server-configured copies.
-- Existing shared routing remains the fallback for tournaments without an override.
create function reservation_email.saved_copies(tournament_id text)
returns text language sql stable set search_path = '' as $$
  select coalesce(
    (select array_to_string(cs.recipients, ', ') from reservation_email.copy_settings cs
      where cs.tournament_id = $1),
    (select value->>'registrationEmail' from public.app_settings where id = 'reservation_state'),
    ''
  );
$$;

create function public.reservation_email_copy_settings(p_tournament_id text, p_recipients text[] default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  recipients text[];
begin
  if not exists (select 1 from public.admin_profiles where user_id = auth.uid() and role in ('admin', 'owner')) then
    raise insufficient_privilege using message = 'Approved administrator access is required.';
  end if;
  if p_tournament_id is null or length(p_tournament_id) not between 1 and 240 then
    raise exception 'Select a tournament.';
  end if;
  if p_recipients is not null then
    if cardinality(p_recipients) > 20 or exists (
      select 1 from unnest(p_recipients) address
      where address is null or length(trim(address)) > 254
        or trim(address) !~ '^[^[:space:]@,;<>]+@[^[:space:]@,;<>]+[.][^[:space:]@,;<>]+$'
    ) then
      raise exception 'Enter at most 20 valid email addresses.';
    end if;
    select array(select distinct lower(trim(address)) from unnest(p_recipients) address order by 1) into recipients;
    insert into reservation_email.copy_settings values (p_tournament_id, recipients)
    on conflict (tournament_id) do update set recipients = excluded.recipients;
  end if;
  return reservation_email.saved_copies(p_tournament_id);
end;
$$;
revoke all on function public.reservation_email_copy_settings(text, text[]) from public, anon, authenticated, service_role;
grant execute on function public.reservation_email_copy_settings(text, text[]) to authenticated;

create function public.claim_reservation_email(
  p_reservation_id text, p_token text, p_actor uuid, p_confirm_uncertain boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  booking public.reservations%rowtype;
  last_attempt reservation_email.attempts%rowtype;
  member_ids text[];
  members jsonb;
  tournament jsonb;
  settings jsonb;
  event_data jsonb;
  event_date date;
  snapshot jsonb;
  bucket jsonb;
  attempt_kind text := case when p_actor is null then 'initial' else 'resend' end;
  attempt_id uuid;
  contact_key bytea;
  entrant_state text := 'pending';
  copy_state text := 'pending';
begin
  if p_reservation_id is null or length(p_reservation_id) not between 1 and 240 then
    return jsonb_build_object('state','denied');
  end if;

  if p_actor is null then
    if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('state','denied'); end if;
    select h.member_ids into member_ids from reservation_email.handoffs h
    join public.reservations anchor on anchor.id = h.reservation_id and anchor.created_at = h.booking_created_at
    where h.reservation_id = p_reservation_id and h.expires_at > clock_timestamp()
      and h.token_hash = sha256(convert_to(p_token, 'UTF8'));
    if not found then return jsonb_build_object('state','denied'); end if;
  else
    if p_token is not null or not exists (
      select 1 from public.admin_profiles where user_id = p_actor and role in ('owner','admin')
    ) then return jsonb_build_object('state','denied'); end if;

    select h.member_ids into member_ids from reservation_email.handoffs h
    join public.reservations anchor on anchor.id = h.reservation_id and anchor.created_at = h.booking_created_at
      where h.member_ids @> array[p_reservation_id];
    if not found then
      -- Historical bookings have no handoff. Resolve team membership only within
      -- the selected tournament, using persisted group and member IDs.
      select array_agg(r.id order by r.data->>'reservationMemberIndex', r.id) into member_ids
      from public.reservations selected join public.reservations r on r.id = selected.id or (
        r.tournament_id = selected.tournament_id
        and nullif(selected.data->>'reservationGroupId','') = r.data->>'reservationGroupId'
        and r.id = r.data->>'reservationGroupId' || '-' ||
          case r.data->>'reservationMemberIndex' when '0' then '1' when '1' then '2' when '2' then '3' end
        and selected.id = selected.data->>'reservationGroupId' || '-' ||
          case selected.data->>'reservationMemberIndex' when '0' then '1' when '1' then '2' when '2' then '3' end
      ) where selected.id = p_reservation_id;
    end if;
  end if;

  select * into booking from public.reservations where id = member_ids[1];
  if not found or booking.tournament_id is null
     or coalesce(nullif(booking.data->>'status',''), 'Registered') not in ('Registered','Waitlisted')
     or nullif(trim(booking.email),'') is null then
    return jsonb_build_object('state','denied');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('reservation-email:booking:' || booking.id, 0));
  select a.* into last_attempt from reservation_email.attempts a
  where a.reservation_id = booking.id and (p_actor is not null or a.kind = 'initial')
  order by a.created_at desc limit 1;
  if found then
    if p_actor is null then
      return jsonb_build_object('state','existing','entrant',last_attempt.entrant,'copy',last_attempt.copy);
    end if;
    if last_attempt.created_at > clock_timestamp() - interval '2 minutes' then
      return jsonb_build_object('state','cooldown');
    end if;
    if (last_attempt.entrant in ('pending','unknown') or last_attempt.copy in ('pending','unknown'))
       and not coalesce(p_confirm_uncertain, false) then
      return jsonb_build_object('state','uncertain');
    end if;
    -- Retry only the unfinished delivery when the previous attempt partially succeeded.
    if last_attempt.entrant in ('accepted','skipped') and last_attempt.copy not in ('accepted','skipped') then
      entrant_state := 'skipped';
    elsif last_attempt.copy in ('accepted','skipped') and last_attempt.entrant not in ('accepted','skipped') then
      copy_state := 'skipped';
    end if;
  elsif p_actor is null and exists (
    select 1 from reservation_email.attempts a where a.reservation_id = booking.id
  ) then
    -- An explicit staff send can precede the browser's first confirmation request.
    return jsonb_build_object('state','already_handled');
  end if;

  contact_key := sha256(convert_to(lower(trim(booking.email)), 'UTF8'));
  if p_actor is null then
    perform pg_advisory_xact_lock(hashtextextended('reservation-email:contact:' || encode(contact_key,'hex'), 0));
    if (select count(*) from reservation_email.attempts a
        where a.kind = 'initial' and a.recipient_key = contact_key
          and a.created_at > clock_timestamp() - interval '10 minutes') >= 8 then
      return jsonb_build_object('state','limited');
    end if;
  else
    perform pg_advisory_xact_lock(hashtextextended('reservation-email:admin:' || p_actor::text, 0));
    if (select count(*) from reservation_email.attempts a
        where a.kind = 'resend' and a.requested_by = p_actor
          and a.created_at > clock_timestamp() - interval '10 minutes') >= 30 then
      return jsonb_build_object('state','limited');
    end if;
  end if;

  insert into reservation_email.attempts (reservation_id,kind,requested_by,recipient_key,entrant,copy)
  values (booking.id,attempt_kind,p_actor,contact_key,entrant_state,copy_state)
  returning id into attempt_id;

  select value into settings from public.app_settings where id = 'reservation_state';
  bucket := settings->'reservationsByTournament'->booking.tournament_id;
  select s.data, s.sort_date into event_data, event_date from public.schedule_events s
    where s.id = booking.tournament_id or s.data->>'eventId' = booking.tournament_id
    order by (s.id = booking.tournament_id) desc, s.id limit 1;
  snapshot := coalesce(event_data->'publicInfo', bucket->'publicTournamentInfo',
    case when settings->>'tournamentKey' = booking.tournament_id then settings->'publicTournamentInfo' end);
  tournament := jsonb_build_object(
    'name', coalesce(nullif(snapshot->>'name',''), nullif(event_data->>'name',''), nullif(bucket->>'tournamentName',''), 'Tournament'),
    'date', coalesce(nullif(snapshot->>'date',''), nullif(event_data->>'startDate',''), event_date::text, nullif(bucket->>'tournamentDate','')),
    'startTime', coalesce(nullif(snapshot->>'startTime',''), nullif(event_data->>'startTime',''), nullif(bucket->>'tournamentStartTime','')),
    'center', coalesce(nullif(snapshot->>'center',''), nullif(event_data->>'center',''), nullif(bucket->>'tournamentCenter','')),
    'address', coalesce(nullif(snapshot->>'location',''), nullif(event_data->>'address',''), nullif(bucket->>'tournamentAddress',''))
  );

  select jsonb_agg(jsonb_build_object(
    'name', coalesce(r.data->>'name', r.name), 'nickname', r.data->>'nickname',
    'tbd', lower(trim(coalesce(r.data->>'name',r.name,''))) = 'tbd'
  ) order by array_position(member_ids,r.id)) into members
  from public.reservations r where r.id = any(member_ids) and r.tournament_id = booking.tournament_id
    and (p_actor is not null or r.created_at = booking.created_at);

  return jsonb_build_object(
    'state','claimed','attemptId',attempt_id,'entrant',entrant_state,'copy',copy_state,
    'copyRecipients',reservation_email.saved_copies(booking.tournament_id),'tournament',tournament,
    'reservation',jsonb_build_object(
      'name',coalesce(booking.data->>'name',booking.name),'nickname',booking.data->>'nickname',
      'status',coalesce(nullif(booking.data->>'status',''),'Registered'),
      'confirmationNumber',coalesce(booking.data->>'confirmationNumber',booking.data->>'registrationNumber'),
      'email',booking.email,'phone',booking.phone,'note',booking.data->>'note','members',members
    )
  );
end;
$$;
revoke all on function public.claim_reservation_email(text,text,uuid,boolean) from public, anon, authenticated, service_role;
grant execute on function public.claim_reservation_email(text,text,uuid,boolean) to service_role;

create function public.finish_reservation_email(p_attempt_id uuid, p_delivery text, p_result text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_result is null or p_result not in ('accepted','rejected','unknown','skipped') then
    raise exception 'Invalid email outcome.';
  end if;
  if p_delivery = 'entrant' then
    update reservation_email.attempts set entrant = p_result where id = p_attempt_id and entrant = 'pending';
  elsif p_delivery = 'copy' then
    update reservation_email.attempts set copy = p_result where id = p_attempt_id and copy = 'pending';
  else
    raise exception 'Invalid email delivery type.';
  end if;
end;
$$;
revoke all on function public.finish_reservation_email(uuid,text,text) from public, anon, authenticated, service_role;
grant execute on function public.finish_reservation_email(uuid,text,text) to service_role;
notify pgrst, 'reload schema';
commit;
