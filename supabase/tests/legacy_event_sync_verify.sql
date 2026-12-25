-- Run on a disposable local test database after all migrations.
-- All fixtures and helper functions are rolled back.
begin;

create function pg_temp.assert_sync(ok boolean, explanation text)
returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'Legacy sync assertion failed: %', explanation; end if; end;
$$;

insert into auth.users(id,email) values
 ('f0251200-0000-4000-8000-000000000001','sync-owner@example.test'),
 ('f0251200-0000-4000-8000-000000000002','other-owner@example.test');

select pg_temp.assert_sync(not has_function_privilege('anon','public.organizer_save_legacy_event(uuid,jsonb,bigint,uuid)','execute'),'anonymous save access');
select pg_temp.assert_sync(has_function_privilege('authenticated','public.organizer_save_legacy_event(uuid,jsonb,bigint,uuid)','execute'),'owner save access');
select pg_temp.assert_sync(not has_table_privilege('authenticated','public.events','DELETE'),'deletion remains RPC-only');
select pg_temp.assert_sync(not has_table_privilege('authenticated','public.event_v2_requests','SELECT'),'receipts remain server-only');
select pg_temp.assert_sync(not has_function_privilege('authenticated','public.enroll_legacy_event_revision()','EXECUTE'),'enrollment helper stays server-only');

set local role authenticated;
select set_config('request.jwt.claim.sub','f0251200-0000-4000-8000-000000000001',true);
select set_config('request.jwt.claim.role','authenticated',true);

do $$
declare
 event_id uuid := 'f0251200-0000-4000-8000-000000000011';
 old_native_id uuid := 'f0251200-0000-4000-8000-000000000031';
 no_op_id uuid := 'f0251200-0000-4000-8000-000000000032';
 body jsonb := jsonb_build_object('id',event_id,'name','Original','venue','','createdAt',1700000000000,
   'status','setup','settings','{}'::jsonb,'courts','[]'::jsonb,'teams','[]'::jsonb,'rounds','[]'::jsonb,'format','koc');
 reply jsonb;
 native_body jsonb;
begin
 -- An installed native client can keep creating/updating an unenrolled event.
 native_body:=jsonb_set(body,'{id}',to_jsonb(old_native_id::text));
 insert into public.events(id,user_id,state,updated_at) values(old_native_id,auth.uid(),native_body,'2099-01-01');
 perform pg_temp.assert_sync((select revision=1 and not legacy_revision_required and updated_at<'2099-01-01' from public.events where id=old_native_id),'old native insert stays available with server revision/time');
 update public.events set state=jsonb_set(native_body,'{name}','"Old native update"'),updated_at='2099-01-01' where id=old_native_id;
 perform pg_temp.assert_sync((select revision=2 and not legacy_revision_required from public.events where id=old_native_id),'old native update remains available before enrollment');
 native_body:=jsonb_set(native_body,'{name}','"Old native upsert"');
 -- The same insert/update shape emitted by the old Supabase upsert client.
 insert into public.events(id,user_id,state,updated_at,deleted_at)
 values(old_native_id,auth.uid(),native_body,'2099-01-01',null)
 on conflict(id) do update set user_id=excluded.user_id,state=excluded.state,
   updated_at=excluded.updated_at,deleted_at=excluded.deleted_at;
 perform pg_temp.assert_sync((select revision=3 and not legacy_revision_required and state->>'name'='Old native upsert' and updated_at<'2099-01-01' from public.events where id=old_native_id),'real old-native upsert succeeds and advances server revision');
 reply:=public.organizer_save_legacy_event(old_native_id,jsonb_set(native_body,'{name}','"New client stale draft"'),2,'f0251200-0000-4000-8000-000000000041');
 perform pg_temp.assert_sync(reply->>'status'='conflict' and (select not legacy_revision_required from public.events where id=old_native_id),'stale new draft cannot overwrite or enroll the old live event');
 reply:=public.organizer_save_legacy_event(old_native_id,native_body,3,'f0251200-0000-4000-8000-000000000042');
 perform pg_temp.assert_sync(reply->>'status'='applied' and reply->>'revision'='3' and (select legacy_revision_required from public.events where id=old_native_id),'accepted unchanged CAS save atomically enrolls without double revision');
 begin
  insert into public.events(id,user_id,state,updated_at,deleted_at)
  values(old_native_id,auth.uid(),jsonb_set(native_body,'{name}','"Old overwrite must stop"'),'2099-01-01',null)
  on conflict(id) do update set user_id=excluded.user_id,state=excluded.state,
    updated_at=excluded.updated_at,deleted_at=excluded.deleted_at;
  raise exception 'Enrolled old-native upsert was accepted';
 exception when sqlstate 'P0001' then if sqlerrm not like 'UPDATE_REQUIRED:%' then raise; end if; end;
 begin
  update public.events set legacy_revision_required=false where id=old_native_id;
  raise exception 'Old client downgraded enrollment';
 exception when sqlstate 'P0001' then if sqlerrm not like 'UPDATE_REQUIRED:%' then raise; end if; end;
 -- A separate new-client event starts guarded on its first accepted save.
 reply:=public.organizer_save_legacy_event(event_id,body,0,'f0251200-0000-4000-8000-000000000021');
 perform pg_temp.assert_sync(reply->>'status'='applied' and reply->>'revision'='1','new event starts at server revision one');
 perform pg_temp.assert_sync((select legacy_revision_required from public.events where id=event_id),'new CAS event is enrolled in the same transaction');
 perform pg_temp.assert_sync((reply->>'updatedAt')::timestamptz > '2026-01-01'::timestamptz,'server owns updated time');
 reply:=public.organizer_save_legacy_event(event_id,body,0,'f0251200-0000-4000-8000-000000000021');
 perform pg_temp.assert_sync(reply->>'status'='replayed' and reply->>'revision'='1','ambiguous retry is idempotent');
 reply:=public.organizer_save_legacy_event(event_id,jsonb_set(body,'{name}','"Stale writer"'),0,'f0251200-0000-4000-8000-000000000022');
 perform pg_temp.assert_sync(reply->>'status'='conflict' and reply->>'revision'='1','stale base is rejected');
 perform pg_temp.assert_sync(reply#>>'{state,name}'='Original','conflict returns authoritative state');
 reply:=public.organizer_save_legacy_event(event_id,jsonb_set(body,'{name}','"Accepted writer"'),1,'f0251200-0000-4000-8000-000000000023');
 perform pg_temp.assert_sync(reply->>'status'='applied' and reply->>'revision'='2','expected revision advances atomically');
 begin
  update public.events set state=jsonb_set(body,'{name}','"Old installed PWA"') where id=event_id;
  raise exception 'Direct old-client update was allowed';
 exception when sqlstate 'P0001' then
  if sqlerrm not like 'UPDATE_REQUIRED:%' then raise; end if;
 end;
 begin
  perform public.organizer_save_legacy_event(event_id,jsonb_set(body,'{name}','"Different payload"'),0,'f0251200-0000-4000-8000-000000000021');
  raise exception 'A receipt was reused for another payload';
 exception when invalid_parameter_value then null;
 end;
 begin
  perform public.organizer_save_legacy_event(event_id,body-'status',2,'f0251200-0000-4000-8000-000000000024');
  raise exception 'Missing status was accepted';
 exception when invalid_parameter_value then null;
 end;
 begin
  perform public.organizer_save_legacy_event(event_id,jsonb_set(body,'{schemaVersion}','2'),2,'f0251200-0000-4000-8000-000000000043');
  raise exception 'Legacy RPC bypassed the Americano protocol';
 exception when invalid_parameter_value then null; end;
 begin
  insert into public.events(id,user_id,state,protocol_version)
  values(no_op_id,auth.uid(),jsonb_set(jsonb_set(body,'{id}',to_jsonb(no_op_id::text)),'{schemaVersion}','2'),2);
  raise exception 'Direct protocol-2 write bypassed its existing guard';
 exception when sqlstate 'P0001' then if sqlerrm not like 'UPDATE_REQUIRED%' then raise; end if; end;
end;
$$;

-- A privileged owner RPC changing the roster must invalidate stale score drafts.
reset role;
update public.events set state=jsonb_set(state,'{venue}','"Owner RPC edit"'),updated_at='2099-01-01',legacy_revision_required=false
 where id='f0251200-0000-4000-8000-000000000011';
select pg_temp.assert_sync((select revision=3 and legacy_revision_required and updated_at < '2099-01-01'::timestamptz from public.events where id='f0251200-0000-4000-8000-000000000011'),'privileged legacy changes advance revision/time and cannot downgrade enrollment');

set local role authenticated;
select set_config('request.jwt.claim.sub','f0251200-0000-4000-8000-000000000002',true);
do $$
begin
 begin
  perform public.organizer_save_legacy_event('f0251200-0000-4000-8000-000000000011',
   jsonb_build_object('id','f0251200-0000-4000-8000-000000000011','status','setup','courts','[]'::jsonb,'teams','[]'::jsonb,'rounds','[]'::jsonb),3,'f0251200-0000-4000-8000-000000000025');
  raise exception 'Another owner was allowed to save the event';
 exception when sqlstate 'P0001' then
  if sqlerrm <> 'This event could not be found or you do not own it.' then raise; end if;
 end;
end;
$$;

select set_config('request.jwt.claim.sub','f0251200-0000-4000-8000-000000000001',true);
select public.delete_event('f0251200-0000-4000-8000-000000000011');
do $$
declare reply jsonb;
begin
 reply:=public.organizer_save_legacy_event('f0251200-0000-4000-8000-000000000011',
  jsonb_build_object('id','f0251200-0000-4000-8000-000000000011','status','setup','courts','[]'::jsonb,'teams','[]'::jsonb,'rounds','[]'::jsonb),3,'f0251200-0000-4000-8000-000000000026');
 perform pg_temp.assert_sync(reply->>'status'='deleted','offline draft cannot recreate tombstoned UUID');
end;
$$;
reset role;
select pg_temp.assert_sync((select state is null and deleted_at is not null from public.events where id='f0251200-0000-4000-8000-000000000011'),'tombstoned body stays removed');
select pg_temp.assert_sync((select count(*)=2 from public.event_v2_requests where event_id='f0251200-0000-4000-8000-000000000011'),'only accepted requests leave receipts');

rollback;
