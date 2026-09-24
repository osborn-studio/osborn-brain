-- Owner-only controlled recovery; stop/drain every API process first.
-- psql -X -v ON_ERROR_STOP=1 -v namespace_id=<UUID> -v expected_generation=<N>
--   -v expected_standby=<old pin> -v standby_name=<verified promotion target>
--   -c 'SET ROLE brain_deletion_owner' -f recover-managed.sql
-- Login must be authorized to SET ROLE to the existing database owner (with TEMP privilege).
-- Add -v verify_only=true to prove an already-applied expected_generation+1/new pin.
\if :{?verify_only}
\else
\set verify_only false
\endif
-- This does NOT reconstruct lost tombstones or authorize a ledger PITR restore.
BEGIN;
SET LOCAL synchronous_commit=on;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL statement_timeout=0;
SET LOCAL lock_timeout='5s';
CREATE TEMP TABLE recovery_request AS SELECT :'namespace_id'::uuid AS namespace_id,
 :'expected_generation'::bigint AS generation, :'expected_standby'::text AS old_standby,
 :'standby_name'::text AS new_standby, :'verify_only'::boolean AS verify_only;
DO $$ DECLARE n deletion_private.namespace; d deletion_private.durability; r recovery_request;
BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolcanlogin))
 OR current_user<>(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='deletion_private.namespace'::regclass) THEN
  RAISE EXCEPTION 'exact non-login schema owner required';
 END IF;
 SELECT * INTO STRICT n FROM deletion_private.namespace WHERE singleton FOR UPDATE;
 SELECT * INTO STRICT d FROM deletion_private.durability WHERE singleton FOR UPDATE;
 SELECT * INTO STRICT r FROM recovery_request;
 IF n.namespace_id<>r.namespace_id OR d.mode<>'managed_sync' THEN
  RAISE EXCEPTION 'recovery CAS mismatch';
 END IF;
 IF r.verify_only THEN
  IF n.generation<>r.generation+1 OR d.sync_standby_name IS DISTINCT FROM r.new_standby THEN
   RAISE EXCEPTION 'recovery verification CAS mismatch';
  END IF;
  -- A fresh WAL barrier proves the already-applied state without a second increment.
  UPDATE deletion_private.durability SET barrier=gen_random_uuid() WHERE singleton;
 ELSE
  IF n.generation<>r.generation OR d.sync_standby_name IS DISTINCT FROM r.old_standby THEN
   RAISE EXCEPTION 'recovery CAS mismatch';
  END IF;
  UPDATE deletion_private.durability SET sync_standby_name=r.new_standby,barrier=gen_random_uuid() WHERE singleton;
  UPDATE deletion_private.namespace SET generation=generation+1 WHERE singleton;
 END IF;
 IF NOT deletion_private.storage_ready() THEN RAISE EXCEPTION 'replacement topology not ready'; END IF;
 PERFORM set_config('brain.ledger_session',gen_random_uuid()::text,false);
END $$;
COMMIT;
DO $$ DECLARE s jsonb; until_time timestamptz:=clock_timestamp()+interval '5 seconds';
BEGIN
 -- POST_COMMIT_PROOF
 s:=deletion_private.storage_state();
 LOOP
  EXIT WHEN deletion_private.storage_proof((s->>'lsn')::pg_lsn,s->>'backend',s->>'session');
  IF clock_timestamp()>until_time THEN RAISE EXCEPTION 'recovery proof unavailable; outcome unknown'; END IF;
  PERFORM pg_sleep(0.025);
 END LOOP;
EXCEPTION WHEN OTHERS THEN
 RAISE EXCEPTION 'recovery committed locally; standby flush unproven; inspect state and use verify_only before reopening API';
END $$;
SELECT namespace_id,generation FROM deletion_private.namespace;
