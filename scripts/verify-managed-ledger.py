"""Disposable local physical replication fixture. Never uses cloud credentials."""
import json, os, pathlib, shutil, socket, subprocess, tempfile, time
root = pathlib.Path(__file__).resolve().parent.parent
pg_bin = os.environ.get('BRAIN_TEST_PG_BIN')
if pg_bin: os.environ['PATH'] = pg_bin + os.pathsep + os.environ['PATH']
base = pathlib.Path(tempfile.mkdtemp(prefix='bdl-', dir='/tmp'))
primary, standby, replacement = base/'primary', base/'standby', base/'replacement'

def run(args, **kwargs):
    result = subprocess.run(args, capture_output=True, text=True, timeout=60, **kwargs)
    if result.returncode:
        raise RuntimeError(f'{args[0]} failed: {result.stderr[-3000:]}')
    return result.stdout

def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]

pport, sport = free_port(), free_port()
while sport == pport: sport = free_port()
env = {k:v for k,v in os.environ.items() if not k.startswith('PG')}
started = []
try:
    run(['initdb','-D',str(primary),'-A','trust','-U','fixture_admin'], env=env)
    with (primary/'postgresql.conf').open('a') as f:
        f.write(f"\nlisten_addresses='127.0.0.1'\nport={pport}\nunix_socket_directories='{base}'\nwal_level=replica\nmax_wal_senders=4\nwal_keep_size='64MB'\n")
        if os.uname().sysname == 'Darwin': f.write("wal_sync_method='fsync_writethrough'\n")
    run(['pg_ctl','-D',str(primary),'-l',str(base/'primary.log'),'-w','start'], env=env); started.append(primary)
    run(['pg_basebackup','-h','127.0.0.1','-p',str(pport),'-U','fixture_admin','-D',str(standby),'-R','--checkpoint=fast'], env=env)
    with (standby/'postgresql.auto.conf').open('a') as f:
        f.write(f"\nport={sport}\nprimary_conninfo='host=127.0.0.1 port={pport} user=fixture_admin application_name=ledger_replica'\n")
    run(['pg_ctl','-D',str(standby),'-l',str(base/'standby.log'),'-w','start'], env=env); started.append(standby)
    # Reload requires no transaction whose COMMIT would wait for the setting itself.
    with (primary/'postgresql.conf').open('a') as f: f.write("\nsynchronous_standby_names='ledger_replica'\n")
    run(['pg_ctl','-D',str(primary),'reload'], env=env)
    env.update(BRAIN_FIXTURE_PRIMARY=str(pport), BRAIN_FIXTURE_STANDBY=str(sport), BRAIN_FIXTURE_DIR=str(base))
    result = subprocess.run(['bun','run','scripts/verify-managed-ledger.ts'], cwd=root, env=env, timeout=180)
    if result.returncode: raise RuntimeError('Managed fixture acceptance failed')
    # Actual controlled failover: stop old primary before promoting its acknowledged standby.
    run(['pg_ctl','-D',str(primary),'-m','immediate','-w','stop'], env=env)
    started.remove(primary)
    run(['pg_ctl','-D',str(standby),'-w','promote'], env=env)
    nport = free_port()
    while nport in [pport,sport]: nport = free_port()
    run(['pg_basebackup','-h','127.0.0.1','-p',str(sport),'-U','fixture_admin','-D',str(replacement),'-R','--checkpoint=fast'], env=env)
    with (replacement/'postgresql.auto.conf').open('a') as f:
        f.write(f"\nport={nport}\nprimary_conninfo='host=127.0.0.1 port={sport} user=fixture_admin application_name=ledger_replica_2'\n")
    run(['pg_ctl','-D',str(replacement),'-l',str(base/'replacement.log'),'-w','start'], env=env); started.append(replacement)
    with (standby/'postgresql.conf').open('a') as f: f.write("\nsynchronous_standby_names='ledger_replica_2'\n")
    run(['pg_ctl','-D',str(standby),'reload'], env=env)
    env.update(BRAIN_FIXTURE_PROMOTED=str(sport), BRAIN_FIXTURE_REPLACEMENT=str(nport))
    result = subprocess.run(['bun','run','scripts/verify-managed-recovery.ts'], cwd=root, env=env, timeout=120)
    if result.returncode: raise RuntimeError('Managed recovery acceptance failed')
finally:
    for data in reversed(started):
        subprocess.run(['pg_ctl','-D',str(data),'-m','immediate','-w','stop'],capture_output=True,timeout=30,env=env)
    # Only remove the unpredictable directory created by this process.
    shutil.rmtree(base)
