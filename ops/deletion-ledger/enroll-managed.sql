-- psql -X -v ON_ERROR_STOP=1 -v namespace_id=<UUID> -v expected_generation=<N>
--   -v standby_name=<independently verified physical promotion target> -f this-file
-- Non-login schema owner only; admin must first grant it pg_read_all_stats.
-- API paused/drained. This enrolls DB mode, never enables an application.
BEGIN;
SET LOCAL synchronous_commit=on;
SET LOCAL statement_timeout=0;
SET LOCAL lock_timeout='5s';
CREATE TEMP TABLE enrollment_request AS SELECT :'namespace_id'::uuid AS namespace_id,
 :'expected_generation'::bigint AS generation, :'standby_name'::text AS standby_name;
DO $$ DECLARE n deletion_private.namespace; e enrollment_request;
BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolcanlogin))
 OR current_user<>(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='deletion_private.namespace'::regclass) THEN
  RAISE EXCEPTION 'non-login schema owner required';
 END IF;
 SELECT * INTO STRICT n FROM deletion_private.namespace WHERE singleton FOR UPDATE;
 SELECT * INTO STRICT e FROM enrollment_request;
 IF e.namespace_id<>n.namespace_id OR e.generation<>n.generation THEN
  RAISE EXCEPTION 'enrollment fence mismatch';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM deletion_private.durability WHERE singleton AND mode='single_primary' AND sync_standby_name IS NULL) THEN
  RAISE EXCEPTION 'already enrolled; explicit recovery procedure required';
 END IF;
 UPDATE deletion_private.durability SET mode='managed_sync',sync_standby_name=e.standby_name WHERE singleton;
 IF NOT deletion_private.storage_ready() THEN RAISE EXCEPTION 'managed topology not ready'; END IF;
 PERFORM set_config('brain.ledger_session',gen_random_uuid()::text,false);
END $$;
COMMIT;
-- No success line without post-commit replica flush proof. Failure here is an
-- UNKNOWN enrollment outcome, not permission to reset or rerun initialization.
DO $$ DECLARE s jsonb; until_time timestamptz:=clock_timestamp()+interval '5 seconds';
BEGIN
 s:=deletion_private.storage_state();
 LOOP
  EXIT WHEN deletion_private.storage_proof((s->>'lsn')::pg_lsn,s->>'backend',s->>'session');
  IF clock_timestamp()>until_time THEN RAISE EXCEPTION 'enrollment proof unavailable'; END IF;
  PERFORM pg_sleep(0.025);
 END LOOP;
END $$;
SELECT 'managed enrollment proven; application remains disabled' AS status;
