-- Shared by fresh installation and the explicit existing-database upgrades.
-- Global tombstone chain table (idempotent so every upgrade path can include this file).
CREATE TABLE IF NOT EXISTS deletion_private.brain_tombstone (
 seq bigint PRIMARY KEY CHECK(seq BETWEEN 1 AND 9007199254740991),
 namespace text NOT NULL CHECK(namespace ~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'),
 op_id uuid NOT NULL,
 subject text NOT NULL CHECK(subject ~ '^[0-9a-f]{64}$'),
 prev_head_hash text NOT NULL CHECK(prev_head_hash ~ '^[0-9a-f]{64}$'),
 log_head_hash text NOT NULL CHECK(log_head_hash ~ '^[0-9a-f]{64}$'),
 hash text NOT NULL UNIQUE CHECK(hash ~ '^[0-9a-f]{64}$'),
 created_at timestamptz NOT NULL,
 receipt text NOT NULL,
 UNIQUE(namespace,op_id)
);
CREATE OR REPLACE FUNCTION deletion_private.brain_tombstone_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN RAISE EXCEPTION 'brain_tombstone is append-only' USING ERRCODE='55000'; END $$;
CREATE OR REPLACE TRIGGER brain_tombstone_no_update BEFORE UPDATE OR DELETE ON deletion_private.brain_tombstone
 FOR EACH ROW EXECUTE FUNCTION deletion_private.brain_tombstone_immutable();
CREATE OR REPLACE TRIGGER brain_tombstone_no_truncate BEFORE TRUNCATE ON deletion_private.brain_tombstone
 FOR EACH STATEMENT EXECUTE FUNCTION deletion_private.brain_tombstone_immutable();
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

-- Global, append-only tombstone chain (P3-d). Hash contract (clients recompute it verbatim):
--   hash = sha256_hex(utf8(seq || E'\n' || namespace || E'\n' || op_id || E'\n' || subject || E'\n' ||
--                          prev_head_hash || E'\n' || log_head_hash || E'\n' || created_at))
-- seq is the decimal text, op_id is lowercase canonical UUID text, created_at is UTC ISO-8601 with
-- microseconds and a trailing Z (YYYY-MM-DD"T"HH24:MI:SS.US"Z"). Genesis prev_head_hash = 64 zeros.
CREATE OR REPLACE FUNCTION deletion_private.tombstone_hash(seq bigint, ns text, op uuid, subj text, prev text, lh text, at timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws(E'\n',seq::text,ns,op::text,subj,prev,lh,
  pg_catalog.to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),'UTF8')),'hex') $$;

CREATE OR REPLACE FUNCTION deletion_private.tombstone_json(t deletion_private.brain_tombstone) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,deletion_private,pg_temp AS $$
 SELECT jsonb_build_object('seq',t.seq,'namespace',t.namespace,'op_id',t.op_id,'subject',t.subject,
  'prev_head_hash',t.prev_head_hash,'log_head_hash',t.log_head_hash,'hash',t.hash,
  'created_at',to_char(t.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'receipt',t.receipt) $$;

-- No expiry job or deletion API: subject floors AND operation receipts retained indefinitely.
CREATE OR REPLACE FUNCTION deletion_private.call(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,deletion_private,pg_temp AS $$
DECLARE n deletion_private.namespace; t deletion_private.tombstone;
 m text; s text; a text; e bigint; prev bigint; op uuid; current_epoch bigint;
 is_tomb boolean; allowed text[]; bt deletion_private.brain_tombstone; hd deletion_private.brain_tombstone;
 zeros constant text:=repeat('0',64); replayed boolean:=false; since bigint; entries jsonb; cnt integer;
BEGIN
 IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR p->>'protocol' IS DISTINCT FROM 'brain-deletion-ledger/1'
 OR p->>'action' IS NULL OR p->>'action' NOT IN ('latest','advance','tombstone_append','tombstone_head','tombstone_chain') THEN
  RAISE EXCEPTION 'invalid request' USING ERRCODE='22023';
 END IF;
 a:=p->>'action'; is_tomb:=a LIKE 'tombstone\_%';
 IF NOT is_tomb THEN
  IF jsonb_typeof(p->'subject') IS DISTINCT FROM 'string' OR p->>'subject' !~ '^[0-9a-f]{64}$' THEN
   RAISE EXCEPTION 'invalid request' USING ERRCODE='22023';
  END IF;
  s:=p->>'subject';
  allowed:=ARRAY['protocol','subject','action','namespace_id','runtime_generation','epoch','expected_prev_epoch','operation_id'];
 ELSIF a='tombstone_append' THEN
  allowed:=ARRAY['protocol','action','namespace_id','runtime_generation','namespace','op_id','subject','expected_prev_head_hash','log_head_hash'];
 ELSIF a='tombstone_chain' THEN
  allowed:=ARRAY['protocol','action','namespace_id','runtime_generation','since_seq'];
 ELSE
  allowed:=ARRAY['protocol','action','namespace_id','runtime_generation'];
 END IF;
 IF EXISTS(SELECT 1 FROM jsonb_object_keys(p) k WHERE k<>ALL(allowed))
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
 IF is_tomb THEN
  IF a='tombstone_append' THEN
   IF jsonb_typeof(p->'namespace') IS DISTINCT FROM 'string' OR p->>'namespace' !~ '^[a-z0-9][a-z0-9_.:-]{0,63}$'
   OR jsonb_typeof(p->'op_id') IS DISTINCT FROM 'string'
   OR p->>'op_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   OR jsonb_typeof(p->'subject') IS DISTINCT FROM 'string' OR p->>'subject' !~ '^[0-9a-f]{64}$'
   OR jsonb_typeof(p->'expected_prev_head_hash') IS DISTINCT FROM 'string' OR p->>'expected_prev_head_hash' !~ '^[0-9a-f]{64}$'
   OR jsonb_typeof(p->'log_head_hash') IS DISTINCT FROM 'string' OR p->>'log_head_hash' !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid tombstone append' USING ERRCODE='22023';
   END IF;
   -- Fixed order: idempotent replay by (namespace,op_id) BEFORE the CAS (the head has moved on).
   SELECT * INTO bt FROM deletion_private.brain_tombstone WHERE namespace=p->>'namespace' AND op_id=(p->>'op_id')::uuid;
   IF FOUND THEN
    IF bt.subject<>p->>'subject' OR bt.log_head_hash<>p->>'log_head_hash' THEN
     RAISE EXCEPTION 'operation conflict' USING ERRCODE='23505';
    END IF;
    replayed:=true;
   ELSE
    SELECT * INTO hd FROM deletion_private.brain_tombstone ORDER BY seq DESC LIMIT 1;
    IF coalesce(hd.hash,zeros)<>p->>'expected_prev_head_hash' THEN
     RAISE EXCEPTION 'head conflict' USING ERRCODE='23505';
    END IF;
    bt.seq:=coalesce(hd.seq,0)+1; bt.namespace:=p->>'namespace'; bt.op_id:=(p->>'op_id')::uuid;
    bt.subject:=p->>'subject'; bt.prev_head_hash:=coalesce(hd.hash,zeros); bt.log_head_hash:=p->>'log_head_hash';
    bt.created_at:=clock_timestamp(); bt.receipt:=gen_random_uuid()::text;
    bt.hash:=deletion_private.tombstone_hash(bt.seq,bt.namespace,bt.op_id,bt.subject,bt.prev_head_hash,bt.log_head_hash,bt.created_at);
    INSERT INTO deletion_private.brain_tombstone VALUES(bt.*);
   END IF;
   RETURN jsonb_build_object('protocol','brain-deletion-ledger/1','runtime_generation',n.generation,
    'namespace_id',n.namespace_id,'durable',true,'replayed',replayed) || deletion_private.tombstone_json(bt);
  ELSIF a='tombstone_head' THEN
   SELECT * INTO hd FROM deletion_private.brain_tombstone ORDER BY seq DESC LIMIT 1;
   RETURN jsonb_build_object('protocol','brain-deletion-ledger/1','runtime_generation',n.generation,
    'namespace_id',n.namespace_id,'durable',true,'max_seq',coalesce(hd.seq,0),
    'hash',coalesce(hd.hash,zeros),'log_head_hash',coalesce(hd.log_head_hash,zeros));
  ELSE
   IF jsonb_typeof(p->'since_seq') IS DISTINCT FROM 'number' OR (p->>'since_seq') !~ '^(0|[1-9][0-9]{0,15})$' THEN
    RAISE EXCEPTION 'invalid since_seq' USING ERRCODE='22023';
   END IF;
   since:=(p->>'since_seq')::bigint;
   -- seq > since_seq, ascending, at most 500 per call (callers page by the last seq).
   SELECT coalesce(jsonb_agg(deletion_private.tombstone_json(c) ORDER BY c.seq),'[]'::jsonb), count(*)
   INTO entries,cnt FROM (SELECT * FROM deletion_private.brain_tombstone WHERE seq>since ORDER BY seq LIMIT 500) c;
   SELECT coalesce(max(seq),0) INTO e FROM deletion_private.brain_tombstone;
   RETURN jsonb_build_object('protocol','brain-deletion-ledger/1','runtime_generation',n.generation,
    'namespace_id',n.namespace_id,'durable',true,'max_seq',e,'entries',entries,
    'truncated',(cnt=500 AND since+cnt<e));
  END IF;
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
