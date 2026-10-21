-- Run ONCE as the existing non-login schema owner on a ledger that already has the durability
-- upgrade (functions + durability table). Pause/drain the ledger API first. Adds the global
-- brain_tombstone chain and the tombstone_append/head/chain actions; latest/advance are unchanged.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolcanlogin))
 OR to_regclass('deletion_private.durability') IS NULL
 OR current_user<>(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='deletion_private.namespace'::regclass) THEN
  RAISE EXCEPTION 'non-login schema owner with durability upgrade required';
 END IF;
END $$;
LOCK TABLE deletion_private.namespace IN ACCESS EXCLUSIVE MODE;
\ir functions.sql
REVOKE ALL ON ALL TABLES IN SCHEMA deletion_private FROM PUBLIC,brain_deletion_client;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA deletion_private FROM PUBLIC,brain_deletion_client;
GRANT EXECUTE ON FUNCTION deletion_private.call(jsonb), deletion_private.storage_state(),
 deletion_private.storage_proof(pg_lsn,text,text) TO brain_deletion_client;
COMMIT;
