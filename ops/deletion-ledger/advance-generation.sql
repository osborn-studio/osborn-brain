-- psql -X -v ON_ERROR_STOP=1 -v expected_generation=1 -v namespace_id=<enrolled UUID>
-- Admin only, before any PA restore; pause PA and drain in-flight requests first.
BEGIN;
SET LOCAL synchronous_commit=on;
SET LOCAL statement_timeout=0;
SET LOCAL lock_timeout='5s';
CREATE TEMP TABLE expected_fence AS SELECT :'namespace_id'::uuid AS namespace_id, :'expected_generation'::bigint AS generation;
DO $$
DECLARE changed integer;
BEGIN
 IF current_setting('fsync')<>'on' OR current_setting('full_page_writes')<>'on' OR pg_is_in_recovery() OR current_setting('synchronous_standby_names')<>'' THEN
  RAISE EXCEPTION 'durability unavailable';
 END IF;
 UPDATE deletion_private.namespace n SET generation=n.generation+1
 FROM expected_fence e WHERE n.namespace_id=e.namespace_id AND n.generation=e.generation;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>1 THEN RAISE EXCEPTION 'generation CAS failed'; END IF;
END $$;
COMMIT;
SELECT namespace_id,generation FROM deletion_private.namespace;
