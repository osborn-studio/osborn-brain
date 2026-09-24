#!/usr/bin/env python3
"""One-shot synthetic route install. Refuse disk/running/concurrent configuration drift."""
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys

CONTAINER = 'daoplatform-public-portal-caddy-1'
CONFIG = Path('/home/ubuntu/daoplatform-public-portal/Caddyfile')
STATE = Path('/var/lib/brain-ledger-rehearsal')
TEMP = '/tmp/brain-ledger-rehearsal.Caddyfile'
ENDPOINT = '/v1/deletion-ledger'


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(*args):
    r = subprocess.run(args, capture_output=True, timeout=30)
    if r.returncode:
        raise RuntimeError('Caddy command failed; no command output or credentials logged')
    return r.stdout


def adapt(path):
    return json.loads(run('docker', 'exec', CONTAINER, 'caddy', 'adapt', '--config', path,
                          '--adapter', 'caddyfile'))


def live():
    return json.loads(run('docker', 'exec', CONTAINER, 'wget', '-qO-',
                         'http://127.0.0.1:2019/config/'))


def without_route(value, count):
    if isinstance(value, list):
        result = []
        for item in value:
            if isinstance(item, dict) and item.get('match') == [{'path': [ENDPOINT]}]:
                count.append(item)
            else:
                result.append(without_route(item, count))
        return result
    if isinstance(value, dict):
        return {k: without_route(v, count) for k, v in value.items()}
    return value


def equivalent_groups(before, after, mapping=None, reverse=None):
    # Caddy renumbers generated group IDs when a handle is inserted. Preserve
    # the exact grouping partition: never allow two groups to merge or split.
    mapping = {} if mapping is None else mapping
    reverse = {} if reverse is None else reverse
    if type(before) is not type(after):
        return False
    if isinstance(before, dict):
        if before.keys() != after.keys():
            return False
        for key in before:
            a, b = before[key], after[key]
            if key == 'group' and isinstance(a, str) and isinstance(b, str) and re.fullmatch(r'group[0-9]+', a) and re.fullmatch(r'group[0-9]+', b):
                if mapping.setdefault(a, b) != b or reverse.setdefault(b, a) != a:
                    return False
            elif not equivalent_groups(a, b, mapping, reverse):
                return False
        return True
    if isinstance(before, list):
        return len(before) == len(after) and all(equivalent_groups(a, b, mapping, reverse) for a, b in zip(before, after))
    return before == after


def private_state():
    state = STATE.stat()
    require(state.st_uid == 0 and state.st_mode & 0o777 == 0o700, 'State must be root-owned 0700')


def verify_delta(before, proposed):
    routes, groups = [], {}
    remaining = without_route(proposed, routes)
    require(equivalent_groups(before, remaining, groups) and len(routes) == 1, 'Unexpected config delta')
    require(routes[0].get('group') in groups.values(), 'New route must share the existing exclusive handle group')
    proxies = []
    def visit(value):
        if isinstance(value, dict):
            if value.get('handler') == 'reverse_proxy':
                proxies.append(value)
            for v in value.values():
                visit(v)
        elif isinstance(value, list):
            for v in value:
                visit(v)
    visit(routes[0])
    require(len(proxies) == 1 and proxies[0].get('upstreams') == [{'dial':'brain-ledger-rehearsal-upstream:43218'}], 'Unexpected upstream')


def approval(original, candidate):
    return {'original_sha256':hashlib.sha256(original).hexdigest(),
            'candidate_sha256':hashlib.sha256(candidate).hexdigest()}


def mark_approved(original, candidate):
    # Called only after successful live verification, never on validation failure.
    fd = os.open(STATE / 'caddy-approved.json', os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(approval(original, candidate), f)
        f.flush()
        os.fsync(f.fileno())


def main(fragment):
    require(sys.platform == 'linux' and os.geteuid() == 0, 'Linux root required')
    private_state()
    lock = (STATE / 'caddy-apply.lock').open('a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    original = CONFIG.read_bytes()
    require(ENDPOINT.encode() not in original, 'Route already exists; inspect before resume')
    require(run('docker', 'exec', CONTAINER, 'cat', '/etc/caddy/Caddyfile') == original, 'Stale bind mount')
    needle = b'{$PUBLIC_DOMAIN} {'
    require(original.count(needle) == 1, 'Unknown site layout')
    before = adapt('/etc/caddy/Caddyfile')
    require(before == live(), 'Running configuration differs from disk')
    candidate = original.replace(needle, needle + b'\n' + fragment.read_bytes(), 1)
    backup = STATE / 'caddy-original'
    with backup.open('xb') as f:
        os.chmod(backup, 0o600)
        f.write(original)
    staged = STATE / 'caddy-candidate'
    fd = os.open(staged, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(candidate)
    run('docker', 'cp', str(staged), CONTAINER + ':' + TEMP)
    run('docker', 'exec', CONTAINER, 'caddy', 'validate', '--config', TEMP,
        '--adapter', 'caddyfile')
    proposed = adapt(TEMP)
    verify_delta(before, proposed)
    require(CONFIG.read_bytes() == original and live() == before, 'Concurrent configuration drift')
    changed = False
    try:
        # A single-file Docker bind mount keeps its inode: do not rename this file.
        changed = True
        CONFIG.write_bytes(candidate)
        require(run('docker', 'exec', CONTAINER, 'cat', '/etc/caddy/Caddyfile') == candidate, 'Bind mount differs')
        run('docker', 'exec', CONTAINER, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile',
            '--adapter', 'caddyfile')
        require(live() == proposed, 'Reload did not produce reviewed configuration')
        mark_approved(original, candidate)
    except BaseException:
        print('apply_failed', file=sys.stderr)
        if changed:
            current = CONFIG.read_bytes()
            # Partial owned writes can be restored; never overwrite an unrelated edit.
            require(current == original or current == candidate or candidate.startswith(current),
                    'Concurrent edit; operator recovery required')
            CONFIG.write_bytes(original)
            run('docker', 'exec', CONTAINER, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile',
                '--adapter', 'caddyfile')
            require(live() == before, 'rollback_failed')
        raise
    finally:
        try:
            run('docker', 'exec', CONTAINER, 'rm', '-f', TEMP)
        except Exception:
            print('candidate_cleanup_failed', file=sys.stderr)
    print(json.dumps({'route_applied': True, 'other_config_unchanged': True,
                      'original_sha256': hashlib.sha256(original).hexdigest(),
                      'candidate_sha256': hashlib.sha256(candidate).hexdigest()}))


if __name__ == '__main__':
    main(Path(sys.argv[1]))
