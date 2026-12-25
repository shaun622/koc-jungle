-- Keep every currently issued address attached to its event. Historical
-- addresses that changed before this migration cannot be reconstructed safely.
begin;
create or replace function public.assign_signup_namespaced_slugs()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
declare base_slug text; candidate text;
begin
  if tg_op='UPDATE' then
    new.account_slug:=old.account_slug;
    new.event_slug:=old.event_slug;
    new.public_slug:=old.public_slug;
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('signup-event-publish',0));
  new.account_slug:=public.normalise_signup_link_part(new.account_slug,'organiser-'||left(new.owner_user_id::text,6));
  if exists(select 1 from public.signup_events e where e.account_slug=new.account_slug and e.owner_user_id<>new.owner_user_id) then
    new.account_slug:=left(new.account_slug,43)||'-'||replace(new.owner_user_id::text,'-','');
  end if;
  base_slug:=public.make_signup_event_slug(new.title,new.starts_at);
  candidate:=base_slug;
  if exists(select 1 from public.signup_events e where e.account_slug=new.account_slug and e.event_slug=candidate) then
    candidate:=left(base_slug,87)||'-'||replace(new.id::text,'-','');
  end if;
  new.event_slug:=candidate;
  return new;
end $$;

create or replace function public.assign_signup_friendly_slug()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if tg_op='UPDATE' then new.friendly_slug:=old.friendly_slug; return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('signup-event-publish',0));
  new.friendly_slug:=public.make_signup_friendly_slug(new.title,new.starts_at,new.id);
  if exists(select 1 from public.signup_events e where e.friendly_slug=new.friendly_slug) then
    new.friendly_slug:=left(new.friendly_slug,67)||'-'||replace(new.id::text,'-','');
  end if;
  return new;
end $$;
drop trigger if exists signup_events_namespaced_slugs on public.signup_events;
create trigger signup_events_namespaced_slugs before insert or update on public.signup_events
  for each row execute function public.assign_signup_namespaced_slugs();
drop trigger if exists signup_events_friendly_slug on public.signup_events;
create trigger signup_events_friendly_slug before insert or update on public.signup_events
  for each row execute function public.assign_signup_friendly_slug();
revoke all on function public.assign_signup_namespaced_slugs(),public.assign_signup_friendly_slug() from public,anon,authenticated;

-- Preserve the complete existing public protocol and receipt semantics behind
-- a private implementation. New request IDs must not admit an exact pair twice.
alter function public.register_public_pair_v3(text,text,text,text,text,text,uuid) rename to register_public_pair_v3_before_identity_fix;
revoke all on function public.register_public_pair_v3_before_identity_fix(text,text,text,text,text,text,uuid) from public,anon,authenticated;
create function public.register_public_pair_v3(p_account_slug text,p_event_slug text,p_team_name text,p_player_one text,p_player_two text,p_contact text,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare signup public.signup_events%rowtype; pair_names text[]; normalized_contact text:=public.americano_normalize_contact(p_contact);
begin
  -- Match every canonical roster writer's source-event -> signup lock order.
  perform 1 from public.events e where e.id=(select s.source_event_uuid from public.signup_events s where s.account_slug=trim(p_account_slug) and s.event_slug=trim(p_event_slug)) for update;
  select * into signup from public.signup_events s where s.account_slug=trim(p_account_slug) and s.event_slug=trim(p_event_slug) for update;
  if found and not exists(select 1 from public.signup_public_requests r where r.signup_event_id=signup.id and r.operation='register-pair-v3' and r.request_id=p_request_id) then
    select array_agg(name order by name) into pair_names from unnest(array[public.americano_normalize_name(p_player_one),public.americano_normalize_name(p_player_two)]) name;
    if exists(select 1 from public.signup_registrations r where r.signup_event_id=signup.id and r.status<>'cancelled'
      and nullif(trim(r.player_two),'') is not null
      and (select array_agg(name order by name) from unnest(array[public.americano_normalize_name(r.player_one),public.americano_normalize_name(r.player_two)]) name)=pair_names
      and normalized_contact<>'' and normalized_contact in (public.americano_normalize_contact(r.contact),public.americano_normalize_contact(r.player_two_contact))) then
      return public.americano_public_rejected(p_request_id,'ALREADY_REGISTERED','This pair and contact are already on the live list. Contact the organiser if it needs changing.');
    end if;
  end if;
  return public.register_public_pair_v3_before_identity_fix(p_account_slug,p_event_slug,p_team_name,p_player_one,p_player_two,p_contact,p_request_id);
end $$;
revoke all on function public.register_public_pair_v3(text,text,text,text,text,text,uuid) from public;
grant execute on function public.register_public_pair_v3(text,text,text,text,text,text,uuid) to anon,authenticated;

alter function public.join_public_single_v3(text,text,uuid,text,text,uuid) rename to join_public_single_v3_before_identity_fix;
revoke all on function public.join_public_single_v3_before_identity_fix(text,text,uuid,text,text,uuid) from public,anon,authenticated;
create function public.join_public_single_v3(p_account_slug text,p_event_slug text,p_registration_id uuid,p_player_two text,p_contact text,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare signup public.signup_events%rowtype; name_key text:=public.americano_normalize_name(p_player_two); contact_key text:=public.americano_normalize_contact(p_contact);
begin
  perform 1 from public.events e where e.id=(select s.source_event_uuid from public.signup_events s where s.account_slug=trim(p_account_slug) and s.event_slug=trim(p_event_slug)) for update;
  select * into signup from public.signup_events s where s.account_slug=trim(p_account_slug) and s.event_slug=trim(p_event_slug) for update;
  if found and not exists(select 1 from public.signup_public_requests r where r.signup_event_id=signup.id and r.operation='join-v3' and r.request_id=p_request_id) then
    if exists(select 1 from public.signup_registrations r where r.signup_event_id=signup.id and r.status<>'cancelled' and contact_key<>''
      and ((public.americano_normalize_name(r.player_one)=name_key and public.americano_normalize_contact(r.contact)=contact_key)
        or (public.americano_normalize_name(r.player_two)=name_key and public.americano_normalize_contact(r.player_two_contact)=contact_key))) then
      return public.americano_public_rejected(p_request_id,'ALREADY_REGISTERED','You are already on the live list. Ask the organiser to pair the two solo requests.');
    end if;
  end if;
  return public.join_public_single_v3_before_identity_fix(p_account_slug,p_event_slug,p_registration_id,p_player_two,p_contact,p_request_id);
end $$;
revoke all on function public.join_public_single_v3(text,text,uuid,text,text,uuid) from public;
grant execute on function public.join_public_single_v3(text,text,uuid,text,text,uuid) to anon,authenticated;

alter table public.signup_public_requests drop constraint signup_public_requests_operation_check;
alter table public.signup_public_requests add constraint signup_public_requests_operation_check
  check(operation in ('register','join','register-player-v2','register-single-v3','register-pair-v3','join-v3','organizer-pair-solos'));

alter table public.signup_registrations add column paired_from_registration_ids uuid[] not null default '{}';
alter function public.get_public_signup_v3(text,text) rename to get_public_signup_v3_before_identity_fix;
revoke all on function public.get_public_signup_v3_before_identity_fix(text,text) from public,anon,authenticated;
create function public.get_public_signup_v3(p_account_slug text,p_event_slug text)
returns jsonb language plpgsql stable security definer set search_path=public,pg_temp as $$
declare reply jsonb; roster jsonb;
begin
  reply:=public.get_public_signup_v3_before_identity_fix(p_account_slug,p_event_slug);
  if reply is null then return null; end if;
  select coalesce(jsonb_agg(item.value||jsonb_build_object('pairedFromRegistrationIds',r.paired_from_registration_ids) order by item.ordinal),'[]'::jsonb)
    into roster from jsonb_array_elements(reply->'registrations') with ordinality item(value,ordinal)
    join public.signup_registrations r on r.id=(item.value->>'id')::uuid;
  return jsonb_set(reply,'{registrations}',roster);
end $$;
revoke all on function public.get_public_signup_v3(text,text) from public;
grant execute on function public.get_public_signup_v3(text,text) to anon,authenticated;

-- Only an authenticated owner can combine two existing requests after both
-- players agree. Preserve the consumed row as cancelled for history.
create function public.organizer_pair_signup_solos(p_first_id uuid,p_second_id uuid,p_first_updated_at timestamptz,p_second_updated_at timestamptz,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare signup public.signup_events%rowtype; first_row public.signup_registrations%rowtype; second_row public.signup_registrations%rowtype;
  prior public.signup_public_requests%rowtype; source_state jsonb; fingerprint text; reply jsonb; source_id uuid;
begin
  if auth.uid() is null then raise exception 'Sign in to pair solo requests.'; end if;
  if p_request_id is null or p_first_id is null or p_second_id is null or p_first_id=p_second_id or p_first_updated_at is null or p_second_updated_at is null then raise exception 'Choose two different current solo requests.'; end if;
  select coalesce(s.source_event_uuid,e.id) into source_id from public.signup_events s join public.signup_registrations r on r.signup_event_id=s.id
    left join public.events e on e.id::text=s.source_event_id and e.user_id=s.owner_user_id
    where r.id=p_first_id and s.owner_user_id=auth.uid();
  if source_id is not null then
    select e.state into source_state from public.events e where e.id=source_id and e.user_id=auth.uid() and e.deleted_at is null for update;
    if not found then raise exception 'This event is unavailable.'; end if;
  end if;
  select s.* into signup from public.signup_events s join public.signup_registrations r on r.signup_event_id=s.id where r.id=p_first_id and s.owner_user_id=auth.uid() for update of s;
  if not found then raise exception 'This sign-up could not be found or you do not own it.'; end if;
  fingerprint:=jsonb_build_array(p_first_id,p_second_id,extract(epoch from p_first_updated_at),extract(epoch from p_second_updated_at))::text;
  select * into prior from public.signup_public_requests r where r.signup_event_id=signup.id and r.operation='organizer-pair-solos' and r.request_id=p_request_id;
  if found then
    if prior.payload_fingerprint<>fingerprint then raise exception 'This request was already used with different solo requests.'; end if;
    reply:=prior.response;
    if signup.protocol_version=2 then reply:=reply||jsonb_build_object('snapshot',public.owner_event_snapshot_v2_internal(source_id,auth.uid())); end if;
    return reply;
  end if;
  if signup.cancelled_at is not null or signup.roster_locked_at is not null or (signup.starts_at is not null and signup.starts_at<=now()) then raise exception 'Pair requests before play starts.'; end if;
  if source_id is null then
    select e.state into source_state from public.events e where e.id::text=signup.source_event_id and e.user_id=auth.uid() and e.deleted_at is null for update;
  end if;
  if source_state is null or source_state->>'status'<>'setup' then raise exception 'Pair requests before play starts.'; end if;
  if signup.entry_mode<>'fixed-pairs' then raise exception 'This event accepts individual players.'; end if;
  if signup.protocol_version=2 then perform set_config('app.americano_v2_rpc','on',true); end if;
  perform 1 from public.signup_registrations r where r.signup_event_id=signup.id and r.id in(p_first_id,p_second_id) order by r.id for update;
  select * into first_row from public.signup_registrations r where r.id=p_first_id and r.signup_event_id=signup.id;
  select * into second_row from public.signup_registrations r where r.id=p_second_id and r.signup_event_id=signup.id;
  if first_row.id is null or second_row.id is null or first_row.status<>'looking' or second_row.status<>'looking'
     or nullif(trim(first_row.player_two),'') is not null or nullif(trim(second_row.player_two),'') is not null
     or first_row.updated_at is distinct from p_first_updated_at or second_row.updated_at is distinct from p_second_updated_at then
    raise exception 'One of these solo requests changed. Refresh and choose again.';
  end if;
  update public.signup_registrations set status='cancelled',cancelled_at=clock_timestamp(),updated_at=clock_timestamp() where id=p_second_id;
  update public.signup_registrations set player_two=second_row.player_one,player_two_contact=second_row.contact,
    pair_completed_at=clock_timestamp(),organizer_rank=null,status='waitlisted',updated_at=clock_timestamp(),
    paired_from_registration_ids=array(select distinct unnest(first_row.paired_from_registration_ids||second_row.paired_from_registration_ids||array[p_second_id])),
    canonical_entrant_id=case when signup.protocol_version=2 then gen_random_uuid() else canonical_entrant_id end,
    canonical_player_two_id=case when signup.protocol_version=2 then coalesce(second_row.canonical_player_one_id,gen_random_uuid()) else canonical_player_two_id end
    where id=p_first_id;
  perform public.rebalance_signup_event(signup.id);
  if signup.protocol_version=2 then perform public.americano_v2_commit_roster_projection(source_id,signup.id); end if;
  reply:=jsonb_build_object('requestId',p_request_id,'registrationId',p_first_id);
  insert into public.signup_public_requests(signup_event_id,operation,request_id,payload_fingerprint,registration_id,response)
    values(signup.id,'organizer-pair-solos',p_request_id,fingerprint,p_first_id,reply);
  if signup.protocol_version=2 then reply:=reply||jsonb_build_object('snapshot',public.owner_event_snapshot_v2_internal(source_id,auth.uid())); end if;
  return reply;
end $$;
revoke all on function public.organizer_pair_signup_solos(uuid,uuid,timestamptz,timestamptz,uuid) from public,anon;
grant execute on function public.organizer_pair_signup_solos(uuid,uuid,timestamptz,timestamptz,uuid) to authenticated;
commit;
