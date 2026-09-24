-- Install ONCE in a dedicated database, using a non-login schema owner.
-- Pre-create brain_deletion_client NOLOGIN; runtime login may inherit only this role.
-- Not a PA migration. Never restore this database from PA/Brain application backups.
BEGIN;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolcanlogin)) THEN
  RAISE EXCEPTION 'install as non-login, non-superuser schema owner';
 END IF;
END $$;
CREATE SCHEMA deletion_private;
REVOKE ALL ON SCHEMA deletion_private FROM PUBLIC;
CREATE TABLE deletion_private.namespace (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 namespace_id uuid NOT NULL DEFAULT gen_random_uuid(),
 generation bigint NOT NULL DEFAULT 1 CHECK(generation BETWEEN 1 AND 9007199254740991),
 retention_days integer NOT NULL DEFAULT 36500 CHECK(retention_days = 36500)
);
INSERT INTO deletion_private.namespace(singleton) VALUES(true);
CREATE TABLE deletion_private.tombstone (
 subject text NOT NULL CHECK(subject ~ '^[0-9a-f]{64}$'),
 epoch bigint NOT NULL CHECK(epoch BETWEEN 2 AND 9007199254740991),
 operation_id uuid NOT NULL,
 receipt uuid NOT NULL DEFAULT gen_random_uuid(),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(subject,epoch), UNIQUE(subject,operation_id)
);
CREATE TABLE deletion_private.durability (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 mode text NOT NULL DEFAULT 'single_primary' CHECK(mode IN ('single_primary','managed_sync')),
 sync_standby_name text,
 CHECK(mode='single_primary' OR (sync_standby_name IS NOT NULL AND sync_standby_name ~ '^[A-Za-z_][A-Za-z0-9_]*$')),
 barrier uuid NOT NULL DEFAULT gen_random_uuid()
);
INSERT INTO deletion_private.durability(singleton) VALUES(true);
\ir functions.sql
REVOKE ALL ON ALL TABLES IN SCHEMA deletion_private FROM PUBLIC,brain_deletion_client;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA deletion_private FROM PUBLIC,brain_deletion_client;
GRANT USAGE ON SCHEMA deletion_private TO brain_deletion_client;
GRANT EXECUTE ON FUNCTION deletion_private.call(jsonb), deletion_private.storage_state(),
 deletion_private.storage_proof(pg_lsn,text,text) TO brain_deletion_client;
COMMIT;
