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
-- No expiry job or deletion API: subject floors AND operation receipts retained indefinitely.
CREATE FUNCTION deletion_private.call(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,deletion_private,pg_temp AS $$
DECLARE n deletion_private.namespace; t deletion_private.tombstone;
 s text; a text; e bigint; prev bigint; op uuid; current_epoch bigint;
BEGIN
 IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR p->>'protocol' IS DISTINCT FROM 'brain-deletion-ledger/1'
 OR jsonb_typeof(p->'subject') IS DISTINCT FROM 'string' OR p->>'subject' !~ '^[0-9a-f]{64}$'
 OR p->>'action' IS NULL OR p->>'action' NOT IN ('latest','advance') THEN
  RAISE EXCEPTION 'invalid request' USING ERRCODE='22023';
 END IF;
 s:=p->>'subject'; a:=p->>'action';
 IF EXISTS(SELECT 1 FROM jsonb_object_keys(p) k WHERE k NOT IN
 ('protocol','subject','action','namespace_id','runtime_generation','epoch','expected_prev_epoch','operation_id'))
 OR jsonb_typeof(p->'runtime_generation') IS DISTINCT FROM 'number'
 OR (p->>'runtime_generation') !~ '^[1-9][0-9]{0,15}$' THEN
  RAISE EXCEPTION 'invalid fields' USING ERRCODE='22023';
 END IF;
 -- Single owner workload: serialize ALL reads/writes with generation changes.
 SELECT * INTO STRICT n FROM deletion_private.namespace WHERE singleton FOR UPDATE;
 IF p->>'namespace_id' IS DISTINCT FROM n.namespace_id::text
 OR p->>'runtime_generation' IS DISTINCT FROM n.generation::text THEN
  RAISE EXCEPTION 'restore gate closed' USING ERRCODE='55000';
 END IF;
 -- Empty standby names can still describe an asynchronous HA cluster. Fail closed
 -- for any connected replica; operators must also exclude offline failover targets.
 IF EXISTS(SELECT 1 FROM pg_stat_replication)
 OR current_setting('synchronous_standby_names') <> '' OR current_setting('synchronous_commit') <> 'on' OR current_setting('fsync') <> 'on' OR current_setting('full_page_writes') <> 'on'
 OR pg_is_in_recovery() THEN RAISE EXCEPTION 'durability unavailable' USING ERRCODE='58000'; END IF;
 -- Caller also commits with synchronous_commit=on; do not acknowledge inside a transaction.
 SELECT coalesce(max(epoch),1) INTO current_epoch FROM deletion_private.tombstone WHERE subject=s;
 IF a='advance' THEN
  IF jsonb_typeof(p->'epoch') IS DISTINCT FROM 'number'
  OR jsonb_typeof(p->'expected_prev_epoch') IS DISTINCT FROM 'number'
  OR (p->>'epoch') !~ '^[1-9][0-9]{0,15}$'
  OR (p->>'expected_prev_epoch') !~ '^[1-9][0-9]{0,15}$'
  OR p->>'operation_id' IS NULL THEN RAISE EXCEPTION 'invalid advance' USING ERRCODE='22023'; END IF;
  e:=(p->>'epoch')::bigint; prev:=(p->>'expected_prev_epoch')::bigint; op:=(p->>'operation_id')::uuid;
  IF e<>prev+1 OR e>9007199254740991 THEN RAISE EXCEPTION 'invalid epoch' USING ERRCODE='22023'; END IF;
  SELECT * INTO t FROM deletion_private.tombstone WHERE subject=s AND operation_id=op;
  IF FOUND THEN
   IF t.epoch<>e THEN RAISE EXCEPTION 'operation conflict' USING ERRCODE='23505'; END IF;
  ELSE
   IF prev<>current_epoch THEN RAISE EXCEPTION 'epoch conflict' USING ERRCODE='23505'; END IF;
   INSERT INTO deletion_private.tombstone(subject,epoch,operation_id) VALUES(s,e,op) RETURNING * INTO t;
  END IF;
 ELSE
  IF p ?| ARRAY['epoch','expected_prev_epoch','operation_id'] THEN
   RAISE EXCEPTION 'invalid latest' USING ERRCODE='22023';
  END IF;
  SELECT * INTO t FROM deletion_private.tombstone WHERE subject=s ORDER BY epoch DESC LIMIT 1;
 END IF;
 RETURN jsonb_strip_nulls(jsonb_build_object('protocol','brain-deletion-ledger/1',
 'subject',s,'epoch',coalesce(t.epoch,1),'operation_id',t.operation_id,
 'runtime_generation',n.generation,'namespace_id',n.namespace_id,'durable',true,
 'retention_days',n.retention_days,'receipt',coalesce(t.receipt::text,n.namespace_id::text || ':genesis:' || s)));
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA deletion_private FROM PUBLIC,brain_deletion_client;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA deletion_private FROM PUBLIC;
GRANT USAGE ON SCHEMA deletion_private TO brain_deletion_client;
GRANT EXECUTE ON FUNCTION deletion_private.call(jsonb) TO brain_deletion_client;
COMMIT;
