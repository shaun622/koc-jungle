-- Progressive revision protocol for the web and installed native clients.
-- Old native saves remain available until a successful revision-aware save
-- enrolls that exact UUID. Enrollment then prevents all stale direct writes.
begin;

alter table public.events
  add column if not exists legacy_revision_required boolean not null default false;

-- Revision zero is reserved for a new UUID. Existing legacy rows must never
-- accept an unversioned offline draft as a new event after this upgrade.
update public.events set revision = 1 where protocol_version = 1 and revision = 0;

-- Reapplication or a partial rollout must never reopen an enrolled event.
update public.events event set legacy_revision_required = true
where event.protocol_version = 1
  and not event.legacy_revision_required
  and exists (
    select 1 from public.event_v2_requests request
    where request.event_id = event.id
      and request.operation = 'organizer_save_legacy_event'
  );

create or replace function public.enforce_legacy_event_revision()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if coalesce(new.protocol_version, 1) <> 1 then return new; end if;
  if tg_op = 'UPDATE' and old.legacy_revision_required then
    -- Neither an old upsert nor an unrelated owner RPC can disable enrollment.
    new.legacy_revision_required := true;
  end if;
  if current_user in ('authenticated', 'anon') and new.legacy_revision_required then
    raise exception using errcode = 'P0001', message = 'UPDATE_REQUIRED: This event uses cloud revisions. Use the updated app or web app to score it.';
  end if;
  -- Also version state changes made by existing signup/deletion owner RPCs.
  -- This invalidates any operator draft based on their previous event state.
  if tg_op = 'INSERT' then
    new.revision := 1;
    new.updated_at := clock_timestamp();
  elsif new.state is distinct from old.state or new.deleted_at is distinct from old.deleted_at then
    new.revision := old.revision + 1;
    new.updated_at := clock_timestamp();
  else
    new.revision := old.revision;
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

drop trigger if exists enforce_legacy_event_revision on public.events;
create trigger enforce_legacy_event_revision
before insert or update on public.events
for each row execute function public.enforce_legacy_event_revision();
revoke all on function public.enforce_legacy_event_revision() from public, anon, authenticated;

create or replace function public.organizer_save_legacy_event(
  p_event_id uuid,
  p_state jsonb,
  p_base_revision bigint,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  owner_id uuid := auth.uid();
  event_row public.events%rowtype;
  receipt public.event_v2_requests%rowtype;
  payload_hash text;
  result_status text := 'applied';
begin
  if owner_id is null then raise exception 'Not authenticated'; end if;
  if p_event_id is null or p_request_id is null or p_base_revision is null or p_base_revision < 0
     or jsonb_typeof(p_state) is distinct from 'object'
     or p_state->>'id' is distinct from p_event_id::text
     or coalesce(p_state->>'schemaVersion', '1') <> '1'
     or coalesce(p_state->>'protocolVersion', '1') <> '1'
     or coalesce(p_state->>'status','') not in ('setup','qualifier','seeding','round-in-progress','between-rounds','complete')
     or jsonb_typeof(p_state->'courts') is distinct from 'array'
     or jsonb_typeof(p_state->'teams') is distinct from 'array'
     or jsonb_typeof(p_state->'rounds') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Invalid legacy event state.';
  end if;

  -- Serializes creation as well as updates. Same UUID, same lock across users.
  perform pg_advisory_xact_lock(hashtextextended('legacy-event:' || p_event_id::text, 0));
  select * into event_row from public.events where id = p_event_id for update;
  if found then
    if event_row.user_id <> owner_id then raise exception 'This event could not be found or you do not own it.'; end if;
    if event_row.deleted_at is not null then return jsonb_build_object('status','deleted'); end if;
    if event_row.protocol_version <> 1 then raise exception 'UPDATE_REQUIRED: Use the event-specific owner protocol.'; end if;
  elsif exists (select 1 from public.event_tombstones where event_id = p_event_id) then
    return jsonb_build_object('status','deleted');
  end if;

  payload_hash := public.americano_v2_payload_hash('organizer_save_legacy_event',
    jsonb_build_object('baseRevision',p_base_revision,'state',p_state));
  select * into receipt from public.event_v2_requests where event_id = p_event_id and request_id = p_request_id;
  if found then
    if receipt.operation <> 'organizer_save_legacy_event' or receipt.payload_sha256 <> payload_hash then
      raise exception using errcode = '22023', message = 'This save request id was already used for different data.';
    end if;
    result_status := 'replayed';
  else
    if event_row.id is not null and event_row.revision <> p_base_revision then
      return jsonb_build_object('status','conflict','revision',event_row.revision::text,
        'state',event_row.state,'updatedAt',event_row.updated_at);
    end if;
    if event_row.id is null and p_base_revision <> 0 then
      return jsonb_build_object('status','deleted');
    end if;
    if event_row.id is null then
      insert into public.events(id,user_id,state,protocol_version,updated_at)
      values(p_event_id,owner_id,p_state,1,clock_timestamp()) returning * into event_row;
    else
      update public.events set state = p_state where id = p_event_id returning * into event_row;
    end if;
    insert into public.event_v2_requests(event_id,request_id,operation,payload_sha256,applied_revision)
    values(p_event_id,p_request_id,'organizer_save_legacy_event',payload_hash,event_row.revision)
    returning * into receipt;
  end if;
  return jsonb_build_object('status',result_status,'revision',event_row.revision::text,
    'committedRevision',receipt.applied_revision::text,'state',event_row.state,'updatedAt',event_row.updated_at);
end;
$$;

-- Accepted CAS receipts are server-only. This AFTER trigger enrolls the UUID
-- while the save transaction still holds its event row lock. No-op saves also
-- enroll, without advancing the revision a second time. Read-only TV clients
-- and rejected CAS drafts do not disrupt the installed native scorer.
create or replace function public.enroll_legacy_event_revision()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.operation = 'organizer_save_legacy_event' then
    update public.events set legacy_revision_required = true
    where id = new.event_id and protocol_version = 1 and not legacy_revision_required;
  end if;
  return new;
end;
$$;

drop trigger if exists enroll_legacy_event_revision on public.event_v2_requests;
create trigger enroll_legacy_event_revision
after insert on public.event_v2_requests
for each row execute function public.enroll_legacy_event_revision();
revoke all on function public.enroll_legacy_event_revision() from public, anon, authenticated;

revoke all on function public.organizer_save_legacy_event(uuid,jsonb,bigint,uuid) from public, anon;
grant execute on function public.organizer_save_legacy_event(uuid,jsonb,bigint,uuid) to authenticated;
-- Internal receipts stay server-only. No new table or broad table grant.
commit;
