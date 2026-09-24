#!/usr/bin/env python3
"""Switch only between privately retained, reviewed rehearsal/original configs."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location('guard', Path(__file__).with_name('apply-caddy.py'))
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)


def main():
    g.require(os.geteuid() == 0 and sys.platform.startswith('linux'), 'Root Linux only')
    g.require(len(sys.argv) == 2 and sys.argv[1] in ('off', 'on'), 'Use off or on')
    mode = sys.argv[1]
    g.private_state()
    with (g.STATE / 'caddy-apply.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        original = (g.STATE / 'caddy-original').read_bytes()
        candidate = (g.STATE / 'caddy-candidate').read_bytes()
        g.require(json.loads((g.STATE / 'caddy-approved.json').read_text()) == g.approval(original,candidate), 'Missing or mismatched successful-apply approval')
        expected, proposed = (candidate, original) if mode == 'off' else (original, candidate)
        g.require(g.CONFIG.read_bytes() == expected, 'Config drift; refusing switch')
        g.require(g.run('docker','exec',g.CONTAINER,'cat','/etc/caddy/Caddyfile') == expected, 'Stale bind mount')
        current = g.adapt('/etc/caddy/Caddyfile')
        g.require(g.live() == current, 'Running config drift')
        temp = g.STATE / 'caddy-switch-candidate'
        temp.write_bytes(proposed)
        os.chmod(temp, 0o600)
        remote = '/tmp/brain-ledger-switch.Caddyfile'
        g.run('docker','cp',str(temp),f'{g.CONTAINER}:{remote}')
        try:
            g.run('docker','exec',g.CONTAINER,'caddy','validate','--config',remote,'--adapter','caddyfile')
            next_config = g.adapt(remote)
            with_ledger, without_ledger = (current,next_config) if mode == 'off' else (next_config,current)
            g.verify_delta(without_ledger,with_ledger)
            if mode == 'on':
                # This fixed synthetic rehearsal is enrolled at generation2.
                # Read credentials inside its own container; never put them in argv.
                probe = """const c=await Bun.file('/run/secrets/ledger.json').json();
const r=await fetch('http://127.0.0.1:43218/v1/deletion-ledger',{method:'POST',
headers:{Authorization:'Bearer '+c.token,'Content-Type':'application/json'},
body:JSON.stringify({protocol:'brain-deletion-ledger/1',action:'latest',subject:'0'.repeat(64),namespace_id:c.namespace,runtime_generation:2}),signal:AbortSignal.timeout(5000)});
const d=await r.json();if(r.status!==200||d.durable!==true||d.runtime_generation!==2||d.namespace_id!==c.namespace||d.subject!=='0'.repeat(64)||!d.receipt)process.exit(1);
console.log('ready');"""
                g.require(g.run('docker','exec','brain-ledger-rehearsal-api-1','bun','-e',probe).strip() == b'ready', 'Synthetic generation2 readiness failed')
            g.require(g.CONFIG.read_bytes() == expected and g.live() == current, 'Concurrent operator drift')
            try:
                g.CONFIG.write_bytes(proposed)
                g.require(g.run('docker','exec',g.CONTAINER,'cat','/etc/caddy/Caddyfile') == proposed, 'Bind readback failed')
                g.run('docker','exec',g.CONTAINER,'caddy','reload','--config','/etc/caddy/Caddyfile','--adapter','caddyfile')
                g.require(g.live() == next_config, 'Live verification failed')
            except BaseException:
                disk = g.CONFIG.read_bytes()
                if disk == proposed or disk == expected or proposed.startswith(disk):
                    g.CONFIG.write_bytes(expected)
                    g.require(g.run('docker','exec',g.CONTAINER,'cat','/etc/caddy/Caddyfile') == expected, 'Rollback bind readback failed')
                    g.run('docker','exec',g.CONTAINER,'caddy','reload','--config','/etc/caddy/Caddyfile','--adapter','caddyfile')
                    g.require(g.live() == current, 'Rollback live verification failed')
                else:
                    raise RuntimeError('Concurrent edit; operator recovery required') from None
                raise
            print(json.dumps({'synthetic_route':mode,'other_routes_preserved':True,'hot_reload':True}))
        finally:
            try:
                g.run('docker','exec',g.CONTAINER,'rm','-f',remote)
            except Exception:
                print('candidate_cleanup_failed',file=sys.stderr)


if __name__ == '__main__':
    main()
