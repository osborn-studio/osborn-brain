-- Run ONCE as the existing non-login schema owner. Pause/drain API beforehand.
-- Installs capability only; remains single_primary until separate enrollment.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolcanlogin))
 OR current_user<>(SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid='deletion_private.namespace'::regclass) THEN
  RAISE EXCEPTION 'non-login schema owner required';
 END IF;
END $$;
LOCK TABLE deletion_private.namespace IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 -- Accept only the required legacy columns/types/keys and no trigger/RLS drift.
 IF EXISTS(SELECT 1 FROM (VALUES
 ('namespace','singleton','boolean'),('namespace','namespace_id','uuid'),('namespace','generation','bigint'),('namespace','retention_days','integer'),
 ('tombstone','subject','text'),('tombstone','epoch','bigint'),('tombstone','operation_id','uuid'),('tombstone','receipt','uuid'),('tombstone','created_at','timestamp with time zone')
 ) required(tbl,col,typ) WHERE NOT EXISTS(
 SELECT 1 FROM pg_attribute a WHERE a.attrelid=to_regclass('deletion_private.'||required.tbl)
 AND a.attname=required.col AND NOT a.attisdropped AND a.attnotnull AND format_type(a.atttypid,a.atttypmod)=required.typ))
 OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='deletion_private.tombstone'::regclass AND contype='u' AND pg_get_constraintdef(oid)='UNIQUE (subject, operation_id)')
 OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='deletion_private.tombstone'::regclass AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (subject, epoch)')
 OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='deletion_private.namespace'::regclass AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (singleton)')
 OR EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid IN ('deletion_private.namespace'::regclass,'deletion_private.tombstone'::regclass) AND NOT tgisinternal)
 OR EXISTS(SELECT 1 FROM pg_rewrite WHERE ev_class IN ('deletion_private.namespace'::regclass,'deletion_private.tombstone'::regclass))
 OR EXISTS(SELECT 1 FROM pg_class WHERE oid IN ('deletion_private.namespace'::regclass,'deletion_private.tombstone'::regclass) AND (relrowsecurity OR relforcerowsecurity OR pg_get_userbyid(relowner)<>current_user))
 OR (SELECT count(*) FROM deletion_private.namespace)<>1 THEN
  RAISE EXCEPTION 'unsupported legacy ledger shape';
 END IF;
END $$;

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
GRANT EXECUTE ON FUNCTION deletion_private.call(jsonb), deletion_private.storage_state(),
 deletion_private.storage_proof(pg_lsn,text,text) TO brain_deletion_client;
COMMIT;
