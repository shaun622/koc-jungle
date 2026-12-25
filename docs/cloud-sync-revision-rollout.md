# Event sync revision rollout

The forward migration `20261225090000_legacy_event_revision_sync.sql` introduces expected server revisions and durable request receipts for legacy KoC event saves. Existing legacy rows are assigned at least revision one. Revision zero means a new UUID. The migration includes a progressive native bridge in the same transaction and retains event deletion RPCs, read-only tombstones and the separate Americano/Tournament protocols.

## Installed native compatibility

An old native client can continue creating and saving events that have never accepted a revision-aware save. Those writes still advance the server revision and use the server clock. A stale new-client draft receives a conflict if an old native save changed its base.

The first accepted `organizer_save_legacy_event` request enrolls that exact event UUID. Its server-only receipt trigger sets `legacy_revision_required` while the save transaction still holds the event row lock. Enrollment is permanent, including when an accepted save leaves the body unchanged. Existing accepted revision-save receipts backfill enrollment, so a reapplication never reopens a protected event.

After enrollment, direct old-native writes to that UUID receive `UPDATE_REQUIRED`. The operator must use the updated native app or the PWA to continue cloud scoring for it. Opening a read-only TV viewer does not enroll an event or disrupt an old native scorer. A rejected new-client draft also leaves the old event unenrolled.

Two old clients editing the same unenrolled event retain the legacy last-write-wins behavior. Those clients do not send an expected revision, so use one scoring operator per unenrolled event until the native rollout completes. The bridge avoids a universal native save block during the store transition while preserving the guard on every enrolled event.

## Release order

1. Rehearse the full migration chain and `supabase/tests/legacy_event_sync_verify.sql` on a disposable database. Run the Americano baseline and the client sync/account regression tests.
2. Arrange a release window between live events. Export any pending local drafts from scoring devices before refreshing them.
3. Apply the forward migration, then release the matching client bundle. The bridge and revision protocol install atomically. An older installed native app keeps saving its unenrolled events while the store release is pending. A new client must use the revision-aware RPC from its first save.
4. Verify an old-native insert, update and upsert on a disposable unenrolled event. Then move its scoring to the updated app or PWA deliberately and verify that the first accepted revision save enrolls it and subsequent old-client writes are rejected. Finish a live old-native event on that client or move its scoring together with the operator.
5. Refresh organizer and TV clients as applicable. Check that a normal edit reaches Synced, a temporary disconnection recovers, and two independent revision-aware writers produce an explicit conflict without changing the winning cloud state.
6. Verify conflict recovery on disposable data. The losing draft must download successfully or remain in a separate local recovery copy in Archived events before the cloud version replaces it.

The new client does not fall back to unsafe direct upserts if its RPC is missing. It keeps the local draft and exposes the sync error. A deployment in the wrong order therefore requires completing the matching migration/client rollout before sync can resume.

## Recovery and rollback

A request ID and its exact JSON payload remain persisted until the cloud acknowledges them. A lost response retries the same receipt. Newer edits within that draft advance only after its own successful acknowledgement. A server conflict pauses automatic retries and keeps the draft.

The conflict dialog always saves a separate local recovery copy before loading the current cloud event. The copy has a fresh event UUID, retains recorded results, loses public signup identities and remains local until the operator explicitly works with it. A cloud tombstone never reuses its UUID.

Keep the forward migration if a client release needs a corrective patch. Never clear enrollment or disable its trigger to restore an old client, because that would reopen protected events to stale overwrites. Use the PWA for an enrolled event while patching the native client. Export local recovery copies and keep the guard active. This change does not reverse scores or delete historical event bodies.

## Local verification performed

The isolated PostgreSQL rehearsal applied both the Americano-only and complete migration chains, ran legacy and bridge contracts twice with migration reapplication, and passed the grants checks. The existing Americano owner-protocol baseline was also exercised against both chains. No table ACL expansion is introduced by the bridge.

Independent database clients verified both gradual-rollout race orders. An old-native save that commits first makes a stale new save conflict without enrolling the event. A new save that commits first enrolls atomically and blocks the old writer. Additional tests verify a single revision-aware winner, receipt replay, enrollment on an unchanged body, and tombstones winning over later offline saves. Existing protocol-2 guards remain effective.

Client regression tests cover transient retry, reconnect reads, clock differences, unknown legacy bases, conflict recovery copies, exact receipt replay after restart, edits made during an unsettled save, independent tab drafts and account-deletion failure recovery. Actual PostgREST, production migrations, installed PWAs and native devices still require the normal release verification. No live deployment was performed by these checks.
