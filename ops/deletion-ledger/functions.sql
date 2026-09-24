-- Shared by fresh installation and the explicit existing-database upgrade.
CREATE OR REPLACE FUNCTION deletion_private.storage_ready() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,deletion_private,pg_temp AS $$
DECLARE m text; pinned text; r record;
BEGIN
 IF current_setting('fsync')<>'on' OR current_setting('full_page_writes')<>'on'
 OR pg_is_in_recovery() THEN RETURN false; END IF;
 SELECT mode,sync_standby_name INTO STRICT m,pinned FROM deletion_private.durability WHERE singleton;
 IF m='single_primary' THEN
  RETURN current_setting('synchronous_standby_names')='' AND NOT EXISTS(SELECT 1 FROM pg_stat_replication);
 END IF;
 IF lower(version()) LIKE '%darwin%' AND current_setting('wal_sync_method')<>'fsync_writethrough' THEN RETURN false; END IF;
 -- Only one simple named physical standby is supported. No wildcard/quorum parsing.
 IF m<>'managed_sync' OR current_setting('synchronous_standby_names') !~ '^[A-Za-z_][A-Za-z0-9_]*$'
 THEN RETURN false; END IF;
 RETURN (SELECT count(*)=1 AND coalesce(bool_and(state='streaming' AND sync_state='sync'
  AND application_name=pinned AND lower(application_name)=lower(current_setting('synchronous_standby_names'))
  AND flush_lsn IS NOT NULL),false) FROM pg_stat_replication);
END $$;

CREATE OR REPLACE FUNCTION deletion_private.storage_state() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,deletion_private,pg_temp AS $$
BEGIN
 IF NOT deletion_private.storage_ready() THEN RAISE EXCEPTION 'durability unavailable' USING ERRCODE='58000'; END IF;
 RETURN jsonb_build_object('mode',(SELECT mode FROM deletion_private.durability WHERE singleton),
  'backend',pg_backend_pid()::text || ':' || (SELECT extract(epoch FROM backend_start)::text FROM pg_stat_activity WHERE pid=pg_backend_pid()),
  'session',current_setting('brain.ledger_session',true),
  'lsn',pg_current_wal_flush_lsn()::text);
END $$;

CREATE OR REPLACE FUNCTION deletion_private.storage_proof(target pg_lsn, backend text, nonce text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,deletion_private,pg_temp AS $$
BEGIN
 IF target IS NULL OR nonce IS NULL OR nonce IS DISTINCT FROM current_setting('brain.ledger_session',true)
 OR backend IS DISTINCT FROM pg_backend_pid()::text || ':' || (SELECT extract(epoch FROM backend_start)::text FROM pg_stat_activity WHERE pid=pg_backend_pid())
 OR NOT deletion_private.storage_ready()
 OR (SELECT mode FROM deletion_private.durability WHERE singleton)<>'managed_sync' THEN RETURN false; END IF;
 RETURN (SELECT count(*)=1 AND coalesce(bool_and(state='streaming' AND sync_state='sync'
  AND application_name=(SELECT sync_standby_name FROM deletion_private.durability WHERE singleton)
  AND lower(application_name)=lower(current_setting('synchronous_standby_names'))
  AND flush_lsn>=target),false) FROM pg_stat_replication);
END $$;

-- No expiry job or deletion API: subject floors AND operation receipts retained indefinitely.
CREATE OR REPLACE FUNCTION deletion_private.call(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,deletion_private,pg_temp AS $$
DECLARE n deletion_private.namespace; t deletion_private.tombstone;
 m text; s text; a text; e bigint; prev bigint; op uuid; current_epoch bigint;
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
 SELECT mode INTO STRICT m FROM deletion_private.durability WHERE singleton FOR SHARE;
 IF current_setting('brain.ledger_expected_mode',true) IS DISTINCT FROM m THEN
  RAISE EXCEPTION 'caller mode mismatch' USING ERRCODE='58000';
 END IF;
 IF NOT deletion_private.storage_ready() THEN
  RAISE EXCEPTION 'durability unavailable' USING ERRCODE='58000';
 END IF;
 IF (SELECT mode FROM deletion_private.durability WHERE singleton)='managed_sync' THEN
  IF current_setting('synchronous_commit')<>'on' THEN
   RAISE EXCEPTION 'managed commit mode required' USING ERRCODE='58000';
  END IF;
  -- Every read and duplicate retry generates WAL, not just newly inserted epochs.
  UPDATE deletion_private.durability SET barrier=gen_random_uuid() WHERE singleton;
 ELSIF current_setting('synchronous_commit')<>'on' THEN
  RAISE EXCEPTION 'synchronous commit required' USING ERRCODE='58000';
 END IF;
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
