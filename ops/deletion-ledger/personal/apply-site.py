#!/usr/bin/env python3
"""Add or remove the personal ledger site (ledger.osbornpa.com) on the shared Daoplatform Caddy.

  apply-site.py apply <site.caddy>   append the reviewed site block, hot reload, verify
  apply-site.py check <site.caddy>   validate and verify the delta against the live config; writes nothing
  apply-site.py remove               restore the exact pre-apply Caddyfile, hot reload, verify

Reuses the reviewed guards of ../https/apply-caddy.py (bind-mount readback, disk/live drift,
group-preserving comparison). The only accepted delta is one new host route for HOST with one
reverse proxy to the ledger upstream behind the exact ledger path, plus HOST as a TLS automation
subject. Every other site, route, logger and TLS policy must stay identical. Refuses on drift,
restores the exact original on any failure, never restarts Caddy or Docker.
"""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys

_here = Path(__file__).resolve().parent
_guard = next(p for p in (_here / 'apply-caddy.py', _here.parent / 'https' / 'apply-caddy.py') if p.exists())
_spec = importlib.util.spec_from_file_location('guard', _guard)
g = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(g)

HOST = 'ledger.osbornpa.com'
ENDPOINT = '/v1/deletion-ledger'
UPSTREAM = [{'dial': 'brain-ledger-rehearsal-upstream:43218'}]
STATE = Path('/var/lib/brain-ledger-personal')
TEMP = '/tmp/brain-ledger-personal.Caddyfile'
# sha256 of the reviewed site.caddy. Any other block (e.g. weaker body limits, a 200 fallback) is
# refused before validation; changing the site means re-review and updating this pin.
REVIEWED_SITE_SHA256 = '2393783269bf52e1aca8ebca3993e35dcd4ba7d72c0b70e022414cdd583efce2'
require = g.require


def reviewed_site(path):
    data = Path(path).read_bytes()
    require(hashlib.sha256(data).hexdigest() == REVIEWED_SITE_SHA256, 'Site block differs from the reviewed site.caddy')
    return data


def _visit(value, found):
    if isinstance(value, dict):
        found.append(value)
        for v in value.values():
            _visit(v, found)
    elif isinstance(value, list):
        for v in value:
            _visit(v, found)
    return found


def _proxies(value):
    return [d for d in _visit(value, []) if d.get('handler') == 'reverse_proxy']


def _strip(after):
    """Return (config without the HOST route and TLS subject, removed HOST routes)."""
    stripped = json.loads(json.dumps(after))
    removed = []
    for server in stripped.get('apps', {}).get('http', {}).get('servers', {}).values():
        kept = []
        for route in server.get('routes', []):
            if route.get('match') == [{'host': [HOST]}]:
                removed.append(route)
            else:
                kept.append(route)
        server['routes'] = kept
    policies = stripped.get('apps', {}).get('tls', {}).get('automation', {}).get('policies')
    if isinstance(policies, list):
        for policy in policies:
            subjects = policy.get('subjects')
            if isinstance(subjects, list) and HOST in subjects:
                subjects.remove(HOST)
    return stripped, removed


def verify_site_delta(before, after):
    stripped, removed = _strip(after)
    require(len(removed) == 1, 'Expected exactly one new site route')
    require(g.equivalent_groups(before, stripped), 'Unexpected change outside the new site')
    route = removed[0]
    require(route.get('terminal') is True, 'Site route must be terminal')
    proxies = _proxies(route)
    require(len(proxies) == 1 and proxies[0].get('upstreams') == UPSTREAM, 'Unexpected upstream')
    # The single proxy must sit under the exact ledger path matcher; the fallback has no proxy.
    path_scoped = [d for d in _visit(route, []) if d.get('match') == [{'path': [ENDPOINT]}]]
    require(len(path_scoped) == 1 and len(_proxies(path_scoped[0])) == 1, 'Proxy must be scoped to the ledger path')


def private_state():
    if not STATE.exists():
        STATE.mkdir(mode=0o700)  # first run: root-owned private state for snapshots/approval
        os.chmod(STATE, 0o700)
    st = STATE.stat()
    require(st.st_uid == 0 and st.st_mode & 0o777 == 0o700, 'State must be root-owned 0700')


def approval(original, candidate):
    return {'original_sha256': hashlib.sha256(original).hexdigest(),
            'candidate_sha256': hashlib.sha256(candidate).hexdigest()}


def _write_private(path, data, exclusive=False):
    flags = os.O_CREAT | os.O_WRONLY | (os.O_EXCL if exclusive else os.O_TRUNC)
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def _switch(expected, proposed, before, reviewed, on_success=None):
    """Write proposed in place (single-file bind mount), reload, verify and run on_success;
    restore expected on any failure, including a failed on_success."""
    require(g.CONFIG.read_bytes() == expected and g.live() == before, 'Concurrent configuration drift')
    try:
        g.CONFIG.write_bytes(proposed)
        require(g.run('docker', 'exec', g.CONTAINER, 'cat', '/etc/caddy/Caddyfile') == proposed, 'Bind mount differs')
        g.run('docker', 'exec', g.CONTAINER, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile')
        require(g.live() == reviewed, 'Reload did not produce the reviewed configuration')
        if on_success:
            on_success()
    except BaseException:
        print('switch_failed', file=sys.stderr)
        disk = g.CONFIG.read_bytes()
        require(disk in (expected, proposed) or proposed.startswith(disk), 'Concurrent edit; operator recovery required')
        g.CONFIG.write_bytes(expected)
        require(g.run('docker', 'exec', g.CONTAINER, 'cat', '/etc/caddy/Caddyfile') == expected, 'Rollback bind readback failed')
        g.run('docker', 'exec', g.CONTAINER, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile')
        require(g.live() == before, 'rollback_failed')
        raise


def _approve(path, record):
    try:
        _write_private(path, json.dumps(record).encode())
    except BaseException:
        path.unlink(missing_ok=True)  # never leave a partial approval behind the rollback
        raise


def _validated(candidate):
    staged = STATE / 'caddy-site-staged'
    _write_private(staged, candidate)  # overwritten each run; never the approved snapshot
    g.run('docker', 'cp', str(staged), g.CONTAINER + ':' + TEMP)
    try:
        g.run('docker', 'exec', g.CONTAINER, 'caddy', 'validate', '--config', TEMP, '--adapter', 'caddyfile')
        return g.adapt(TEMP)
    finally:
        try:
            g.run('docker', 'exec', g.CONTAINER, 'rm', '-f', TEMP)
        except Exception:
            print('candidate_cleanup_failed', file=sys.stderr)


def apply(site, dry_run=False):
    original = g.CONFIG.read_bytes()
    require(HOST.encode() not in original, 'Site already present; inspect before resume')
    require(ENDPOINT.encode() not in original, 'Remove the rehearsal path route first (switch-caddy.py off)')
    require(g.run('docker', 'exec', g.CONTAINER, 'cat', '/etc/caddy/Caddyfile') == original, 'Stale bind mount')
    before = g.adapt('/etc/caddy/Caddyfile')
    require(before == g.live(), 'Running configuration differs from disk')
    candidate = original.rstrip(b'\n') + b'\n\n' + reviewed_site(site).rstrip(b'\n') + b'\n'
    if dry_run:
        verify_site_delta(before, _validated(candidate))
        return {'site_check': HOST, 'delta_verified': True, **approval(original, candidate)}
    approved = STATE / 'caddy-site-approved.json'
    require(not approved.exists(), 'An approved site apply exists; use remove first')
    # Snapshots from an earlier attempt that was rolled back may be replaced (no approval exists).
    _write_private(STATE / 'caddy-site-original', original)
    _write_private(STATE / 'caddy-site-candidate', candidate)
    proposed = _validated(candidate)
    verify_site_delta(before, proposed)
    _switch(original, candidate, before, proposed,
            on_success=lambda: _approve(approved, approval(original, candidate)))
    return {'site_applied': HOST, 'other_config_unchanged': True, **approval(original, candidate)}


def remove():
    original = (STATE / 'caddy-site-original').read_bytes()
    candidate = (STATE / 'caddy-site-candidate').read_bytes()
    require(json.loads((STATE / 'caddy-site-approved.json').read_text()) == approval(original, candidate),
            'Missing or mismatched successful-apply approval')
    require(g.CONFIG.read_bytes() == candidate, 'Config drift; refusing removal')
    require(g.run('docker', 'exec', g.CONTAINER, 'cat', '/etc/caddy/Caddyfile') == candidate, 'Stale bind mount')
    current = g.adapt('/etc/caddy/Caddyfile')
    require(current == g.live(), 'Running config drift')
    restored = _validated(original)
    verify_site_delta(restored, current)
    _switch(candidate, original, current, restored, on_success=lambda: (STATE / 'caddy-site-approved.json').unlink())
    return {'site_removed': HOST, 'other_config_unchanged': True}


def main():
    require(sys.platform.startswith('linux') and os.geteuid() == 0, 'Root Linux only')
    require((len(sys.argv) == 3 and sys.argv[1] in ('apply', 'check')) or (len(sys.argv) == 2 and sys.argv[1] == 'remove'),
            'Use: apply|check <site.caddy> | remove')
    private_state()
    with (STATE / 'caddy-site.lock').open('a') as lock, (g.STATE / 'caddy-apply.lock').open('a') as shared:
        # Hold both the personal lock and the rehearsal scripts' shared operator lock.
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(shared, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = remove() if sys.argv[1] == 'remove' else apply(Path(sys.argv[2]), dry_run=sys.argv[1] == 'check')
    print(json.dumps(result))


if __name__ == '__main__':
    main()
