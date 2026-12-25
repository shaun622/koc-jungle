\set ON_ERROR_STOP on

-- Use only a dedicated fixture owner and synthetic rows in the disposable DB.
select set_config('request.jwt.claim.sub','cccccccc-cccc-4ccc-8ccc-cccccccccccc',false);
select set_config('request.jwt.claim.role','authenticated',false);

do $$
declare event_id uuid:='99999999-9999-4999-8999-999999999901'; state jsonb; reply jsonb; signup_id uuid; slug text; public_view jsonb;
  metadata jsonb;
begin
  state:=jsonb_build_object(
    'id',event_id,'schemaVersion',3,'protocolVersion',2,'format','americano','name','V3 public rules fixture',
    'venue','Synthetic court','createdAt',1790340000000,'revision','0','status','setup','settings','{}'::jsonb,
    'courts',jsonb_build_array(jsonb_build_object('id','99999999-9999-4999-8999-999999999902','name','Court 1','position',1,'pointValue',1)),
    'teams','[]'::jsonb,'participants','[]'::jsonb,'rounds','[]'::jsonb,
    'formatConfig','{"rulesVersion":3,"pairingMode":"rotating","scoring":{"kind":"rally","pointsPerMatch":24},"ranking":{"tiebreak":"shared","championship":"golden-point"},"scheduleKind":"full","paceMinutes":10,"paceClockEnabled":false}'::jsonb
  );
  reply:=public.organizer_save_event_v3(event_id,0,'99999999-9999-4999-8999-999999999903',state);
  if reply->>'status'<>'applied' then raise exception 'could not save v3 public-rules fixture: %',reply; end if;

  metadata:='{"accountSlug":"americano-v3-contract","title":"V3 Public Rules Fixture","venue":"Synthetic court","startsAt":null,"endsAt":null,"details":"","prizes":"","timeZone":"Asia/Singapore","organizerName":"Test owner","publicContactMethod":null,"publicContactValue":""}'::jsonb;
  reply:=public.organizer_save_signup_event_v3(event_id,1,null,0,0,'99999999-9999-4999-8999-999999999904',metadata,'[]'::jsonb);
  if reply->>'status'<>'applied' then raise exception 'could not publish v3 public-rules fixture: %',reply; end if;
  signup_id:=(reply#>>'{snapshot,signup,id}')::uuid;
  select event_slug into slug from public.signup_events where id=signup_id;
  if slug is null then raise exception 'v3 signup fixture did not receive a public slug'; end if;

  reply:=public.register_public_player_v2('americano-v3-contract',slug,'V3 Public Player','v3-private@example.invalid','99999999-9999-4999-8999-999999999905');
  if reply->>'status'<>'applied' then raise exception 'public registration through the v3-linked v2 contract failed: %',reply; end if;
  public_view:=public.get_public_signup_v3('americano-v3-contract',slug);
  if public_view#>>'{event,competitionRules,rulesVersion}'<>'3'
     or public_view#>>'{event,competitionRules,pairingMode}'<>'rotating'
     or public_view#>>'{event,competitionRules,scoring,pointsPerMatch}'<>'24'
     or public_view#>>'{event,competitionRules,ranking,championship}'<>'golden-point' then
    raise exception 'public v3 reader omitted or altered the allowlisted rules: %',public_view->'event';
  end if;
  if public_view#>'{registrations,0}' ? 'contact' then raise exception 'public v3 reader exposed a private registration contact'; end if;
  if public_view#>>'{registrations,0,playerOne}'<>'V3 Public Player' then raise exception 'public v3 reader omitted the roster entry'; end if;
end;
$$;

do $$
declare event_key uuid:='99999999-9999-4999-8999-999999999911'; state jsonb; reply jsonb; signup_key uuid; first_solo uuid; second_solo uuid;
  first_stamp timestamptz; second_stamp timestamptz; slug text;
begin
  perform set_config('request.jwt.claim.sub','cccccccc-cccc-4ccc-8ccc-cccccccccccc',true);
  select event.state into state from public.events event where event.id='99999999-9999-4999-8999-999999999901';
  state:=(state-'id'-'revision'-'name'-'teams'-'participants')||jsonb_build_object('id',event_key,'revision','0','name','V3 fixed pairing fixture','teams','[]'::jsonb,'participants','[]'::jsonb);
  state:=jsonb_set(state,'{formatConfig,pairingMode}','"fixed"'::jsonb);
  reply:=public.organizer_save_event_v3(event_key,0,'99999999-9999-4999-8999-999999999912',state);
  if reply->>'status'<>'applied' then raise exception 'Could not create fixed v3 pairing fixture: %',reply; end if;
  reply:=public.organizer_save_signup_event_v3(event_key,1,null,0,0,'99999999-9999-4999-8999-999999999913',
    '{"accountSlug":"v3-fixed-identity","title":"V3 Fixed Identity","venue":"Synthetic court","startsAt":null,"endsAt":null,"details":"","prizes":"","timeZone":"UTC","organizerName":"Test owner","publicContactMethod":null,"publicContactValue":""}'::jsonb,'[]'::jsonb);
  if reply->>'status'<>'applied' then raise exception 'Could not publish fixed v3 pairing fixture: %',reply; end if;
  signup_key:=(reply#>>'{snapshot,signup,id}')::uuid;
  select event_slug into slug from public.signup_events where id=signup_key;
  reply:=public.register_public_single_v3('v3-fixed-identity',slug,'V3 One','v3one@example.invalid','99999999-9999-4999-8999-999999999914'); first_solo:=(reply->>'registrationId')::uuid;
  reply:=public.register_public_single_v3('v3-fixed-identity',slug,'V3 Two','v3two@example.invalid','99999999-9999-4999-8999-999999999915'); second_solo:=(reply->>'registrationId')::uuid;
  select updated_at into first_stamp from public.signup_registrations where id=first_solo;
  select updated_at into second_stamp from public.signup_registrations where id=second_solo;
  reply:=public.organizer_pair_signup_solos(first_solo,second_solo,first_stamp,second_stamp,'99999999-9999-4999-8999-999999999916');
  if reply#>>'{snapshot,event,state,schemaVersion}'<>'3' or jsonb_array_length(reply#>'{snapshot,event,state,teams}')<>1 then raise exception 'V3 pairing returned the wrong canonical event: %',reply; end if;
end $$;

select 'Americano v3 public signup and privacy contract passed' as result;
