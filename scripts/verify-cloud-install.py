#!/usr/bin/env python3
"""CI only: disposable Ubuntu runner, run as root. Never run on a real host.

Provisions a machine shaped like the Daoplatform Brain host (users, loop-backed
data volume, the repository's systemd units), starts Brain from a packaged
release, then exercises ops/cloud/install_release.py end to end:

  1. --check-drift reports no unit differences
  2. --dry-run stages and verifies the next release without switching
  3. a forced post-switch failure rolls back to the running release
  4. a real upgrade switches, keeps Brain paused and healthy

The egress relays are replaced by accept-and-close stubs (drop-ins) so the
synthetic worker never reaches DeepSeek or PA; their real unit files are still
installed byte-for-byte and checked with systemd-analyze.

  sudo python3 scripts/verify-cloud-install.py <archive.tar.gz> <sha256> <release-id>
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import pathlib
import pwd
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

REPO = pathlib.Path(__file__).resolve().parent.parent
CLOUD = REPO / "ops/cloud"
spec = importlib.util.spec_from_file_location("install_release", CLOUD / "install_release.py")
ir = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ir)

BASE, DATA, STATE, UNITS = ir.BASE, ir.DATA, ir.STATE, ir.UNIT_DIR
STUB = '[Service]\nExecStart=\nExecStart=/usr/bin/python3 -I -c "import socket; s = socket.socket(fileno=3); c, _ = s.accept(); c.close()"\n'


def run(*args: str, check: bool = True, timeout: int = 600) -> subprocess.CompletedProcess:
    return subprocess.run(args, check=check, text=True, capture_output=True, timeout=timeout)


def step(message: str) -> None:
    print(f"== {message}", flush=True)


def diagnostics() -> None:
    """Service state and Brain's own stderr, printed only when a check fails."""
    for command in (("systemctl", "status", "--no-pager", "osborn-brain", "osborn-brain-console.socket", "osborn-brain-console.service"),
                    ("journalctl", "--no-pager", "-n", "60", "-u", "osborn-brain", "-u", "osborn-brain-check-*",
                     "-u", "osborn-brain-console.socket", "-u", "osborn-brain-console.service")):
        print(run(*command, check=False).stdout[-4000:], flush=True)
    for name in ("service.stderr.log", "service.stdout.log"):
        log = STATE / "logs" / name
        if log.is_file():
            print(f"-- {name}", log.read_text()[-4000:], sep="\n", flush=True)


def expect(condition: bool, message: str) -> None:
    if not condition:
        diagnostics()
        raise SystemExit(f"FAILED: {message}")
    print(f"   ok: {message}", flush=True)


def installer(*args: str) -> tuple[int, dict]:
    result = run(sys.executable, "-I", str(CLOUD / "install_release.py"), *args, check=False)
    lines = [line for line in result.stdout.splitlines() if line.startswith("{")]
    if not lines:
        print(result.stdout, result.stderr, sep="\n")
        raise SystemExit("FAILED: installer printed no JSON")
    return result.returncode, json.loads(lines[-1])


def prop(name: str) -> str:
    return run("systemctl", "show", "osborn-brain", "--value", "-p", name).stdout.strip()


def healthy() -> bool:
    pid = prop("MainPID")
    if pid == "0":
        return False
    result = run("nsenter", "--target", pid, "--net", "--", "curl", "-sS", "--max-time", "5", "-o", "/dev/null",
                 "-w", "%{http_code}", ir.HEALTH_URL, check=False)
    return result.stdout.strip() == "200"


def wait_healthy(seconds: int = 60) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if run("systemctl", "is-active", "osborn-brain", check=False).stdout.strip() == "active" and healthy():
            return True
        time.sleep(2)
    return False


def provision(archive: pathlib.Path, sha256: str, release_id: str) -> pathlib.Path:
    step("provision users, binaries and the loop-backed data volume")
    for user in (ir.BRAIN_USER, *ir.EGRESS_USERS):
        run("useradd", "--system", "--no-create-home", "--shell", "/usr/sbin/nologin", user)
    account = pwd.getpwnam(ir.BRAIN_USER)
    uid, gid = account.pw_uid, account.pw_gid
    # GitHub runners ship a world-writable /opt; Daoplatform's is 0755, which the release validator requires.
    os.chmod("/opt", 0o755)
    for directory in (BASE, BASE / "bin", BASE / "egress", pathlib.Path("/etc/osborn-brain")):
        directory.mkdir(mode=0o755, parents=True, exist_ok=True)
    shutil.copy2(os.path.realpath(shutil.which("bun")), BASE / "bin/bun")
    (BASE / "bin/claude").write_text('#!/bin/sh\necho "2.1.261 (Claude Code)"\n')
    for binary in ("bun", "claude"):
        os.chmod(BASE / "bin" / binary, 0o755)
    shutil.copy2(CLOUD / "deepseek-egress.py", BASE / "egress/deepseek-egress.py")
    for name in ("deepseek.json", "pa-machine.json"):
        path = pathlib.Path("/etc/osborn-brain") / name
        path.write_text(json.dumps({"provider": "deepseek", "api_type": "standard", "api_key": "synthetic-ci-only-key"}))
        os.chmod(path, 0o600)
    image = BASE / "data.img"
    run("truncate", "-s", "3G", str(image))
    run("mkfs.ext4", "-q", str(image))
    DATA.mkdir(mode=0o755, exist_ok=True)
    mount_unit = run("systemd-escape", "-p", "--suffix=mount", str(DATA)).stdout.strip()
    (UNITS / mount_unit).write_text(f"[Mount]\nWhat={image}\nWhere={DATA}\nType=ext4\nOptions=loop\n")
    run("systemctl", "daemon-reload")
    run("systemctl", "start", mount_unit)
    os.chown(DATA, uid, gid)
    os.chmod(DATA, 0o700)

    step("stage release A with the installer's own staging code")
    data, members, cloud = ir.load_archive(archive, sha256)
    release_a = BASE / f"release-ci-a-{release_id[:12]}"
    ir.stage_release(data, members, release_a, uid, gid)

    step("state directory and synthetic cloud worker configuration")
    intake = DATA / "intake"
    for directory in (STATE, intake, *(STATE / leaf for leaf in ("sources", "artifacts", "receipts", "logs", "config", "backups", "provider-work", "curator-work"))):
        directory.mkdir(mode=0o700, exist_ok=True)
        os.chown(directory, uid, gid)
    pins = json.loads((REPO / "config/local-curator-package.json").read_text())
    # The runtime rejects symlinked dependency paths; Ubuntu's /usr/bin/python3 is one.
    python = os.path.realpath("/usr/bin/python3")
    python_version = run(python, "--version").stdout.split()[1]
    config = {
        "schema_version": 1,
        "service": {"label": "com.osborn.brain-local", "uid": uid, "port": 43127},
        "runtime_root": str(STATE),
        "source_roots": [str(intake)],
        "cloud_machine": {"owner": str(uuid.uuid4()), "producer_commit": "0" * 40, "max_jobs": 1},
        "provider": {"kind": "deepseek-api", "model": "deepseek-flash", "transport": "unix-egress"},
        "dependencies": {
            "bun": {"path": str(BASE / "bin/bun"), "version": "1.3.13"},
            "claude": {"path": str(BASE / "bin/claude"), "version": "2.1.261"},
            "python": {"path": python, "version": python_version},
            "curator": {
                "package_root": f"{release_a}/curator",
                "release_manifest": f"{release_a}/curator-release/release.json",
                "version": pins["version"],
                "release_digest": pins["release_digest"],
            },
        },
    }
    ir.write_new(STATE / "config/runtime.json", json.dumps(config).encode(), 0o600, (uid, gid))
    ir.write_new(STATE / "config/local-console.json", json.dumps({"schema_version": 1, "port": 43127, "concurrency": 1}).encode(), 0o600, (uid, gid))
    # systemd would create the append: logs as root, which the runtime's private-tree check
    # rejects; the live host has them pre-created and owned by the Brain user.
    for name in ("service.stdout.log", "service.stderr.log"):
        ir.write_new(STATE / "logs" / name, b"", 0o600, (uid, gid))

    step("install the repository's units for release A (egress relays stubbed)")
    rendered = ir.render_units(cloud, uid, str(release_a))
    (UNITS / "osborn-brain.service.d").mkdir(mode=0o755, exist_ok=True)
    for name, text in rendered.items():
        (UNITS / name).write_text(text)
    analyze = run("systemd-analyze", "verify", *(str(UNITS / n) for n in ir.VERIFIED_EGRESS), check=False)
    expect(analyze.returncode == 0, f"systemd-analyze accepts the real egress units ({analyze.stderr.strip()[:300]})")
    for service in ("osborn-brain-egress.service", "osborn-brain-pa-egress.service"):
        drop = UNITS / f"{service}.d"
        drop.mkdir(mode=0o755, exist_ok=True)
        (drop / "99-ci-stub.conf").write_text(STUB)
    run("systemctl", "daemon-reload")
    run("systemctl", "start", "osborn-brain-egress.socket", "osborn-brain-pa-egress.socket")
    run("systemctl", "start", "osborn-brain")
    expect(wait_healthy(), "Brain on release A is active and /api/health answers 200 inside its private network")
    expect(ir.paused(STATE / "brain.sqlite"), "a fresh runtime starts hard-paused")
    expect(prop("LimitFSIZE") == str(ir.FILE_SIZE_LIMIT), "the lifted per-file size cap is in effect")
    expect(prop("PrivateNetwork") == "yes", "Brain keeps its private network")
    return release_a


def verify_backup_cycle() -> None:
    work = pathlib.Path(tempfile.mkdtemp(prefix="ci-backup-"))
    os.chmod(work, 0o700)
    key, cert = work / "key.pem", work / "cert.pem"
    run("openssl", "req", "-x509", "-newkey", "rsa:3072", "-nodes", "-keyout", str(key), "-out", str(cert),
        "-days", "2", "-subj", "/CN=ci-brain-backup")
    shutil.copy2(cert, "/etc/osborn-brain/backup-recipient.pem")
    os.chmod("/etc/osborn-brain/backup-recipient.pem", 0o644)
    pathlib.Path("/var/backups/osborn-brain").mkdir(mode=0o700, parents=True, exist_ok=True)
    (BASE / "backup").mkdir(mode=0o755, exist_ok=True)
    shutil.copy2(CLOUD / "backup_export.py", BASE / "backup/backup_export.py")
    for name in ("osborn-brain-backup.service", "osborn-brain-backup.timer"):
        shutil.copy2(CLOUD / name, UNITS / name)
    analyze = run("systemd-analyze", "verify", str(UNITS / "osborn-brain-backup.service"), str(UNITS / "osborn-brain-backup.timer"), check=False)
    expect(analyze.returncode == 0, f"systemd-analyze accepts the backup units ({analyze.stderr.strip()[:300]})")
    run("systemctl", "daemon-reload")
    started = run("systemctl", "start", "osborn-brain-backup.service", check=False, timeout=900)
    result = run("systemctl", "show", "osborn-brain-backup.service", "--value", "-p", "Result").stdout.strip()
    log = run("journalctl", "--no-pager", "-o", "cat", "-u", "osborn-brain-backup.service").stdout
    receipts = [json.loads(line) for line in log.splitlines() if line.startswith("{")]
    expect(started.returncode == 0 and result == "success" and receipts and receipts[-1]["status"] == "exported",
           f"the backup service exported an encrypted backup ({result}; {log[-500:]})")
    expect(prop("MainPID") != "0" and ir.paused(STATE / "brain.sqlite"), "Brain kept running and paused during the export")
    spec = importlib.util.spec_from_file_location("backup_pull", CLOUD / "backup_pull.py")
    bp = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bp)
    dest = work / "pulled"
    pulled = bp.pull(bp.LocalFetcher(pathlib.Path("/var/backups/osborn-brain")), dest, key, cert, keep=30,
                     verify=lambda manifest: bp.bun_verify(manifest, REPO))
    expect(pulled["status"] == "pulled_verified" and pulled["backup_id"] == receipts[-1]["backup_id"],
           f"the export was pulled, decrypted and passed Brain's verifyBackup ({pulled})")
    report = bp.drill(dest / pulled["export"], key, cert, work / "drill", REPO)
    expect(report["status"] == "restore_verified" and report["store_left_db_unchanged"] and report["paused"],
           f"restore drill: integrity, per-table counts, pause state, current store opens it unchanged ({report})")
    expect(run("systemctl", "enable", "--now", "osborn-brain-backup.timer", check=False).returncode == 0
           and run("systemctl", "is-active", "osborn-brain-backup.timer").stdout.strip() == "active", "the daily timer is armed")


def verify_tunnel_account() -> None:
    """A real sshd with the repository's Match block, included first as on Ubuntu, on 127.0.0.1:2222."""
    run("useradd", "--system", "--no-create-home", "--shell", "/usr/sbin/nologin", "brain-console")
    run("usermod", "-p", "*", "brain-console")
    if not pathlib.Path("/usr/sbin/sshd").exists():
        run("apt-get", "update", "-qq")
        run("apt-get", "install", "-y", "-qq", "openssh-server")
    work = pathlib.Path(tempfile.mkdtemp(prefix="ci-sshd-"))
    run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(work / "client"))
    run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(work / "hostkey"))
    keys = pathlib.Path("/etc/ssh/osborn-brain-console")
    keys.mkdir(mode=0o755, exist_ok=True)
    public = " ".join((work / "client.pub").read_text().split()[:2])
    (keys / "authorized_keys").write_text((CLOUD / "console-tunnel.authorized_keys.in").read_text().replace("@PUBLIC_KEY@", public))
    os.chmod(keys / "authorized_keys", 0o644)
    config = work / "sshd_config"
    config.write_text(
        f"Include {CLOUD / 'sshd-osborn-brain-console.conf'}\n"
        f"Port 2222\nListenAddress 127.0.0.1\nHostKey {work / 'hostkey'}\nPidFile {work / 'sshd.pid'}\n"
        "UsePAM yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\n"
        "AllowTcpForwarding yes\n"
    )
    pathlib.Path("/run/sshd").mkdir(mode=0o755, exist_ok=True)
    checked = run("/usr/sbin/sshd", "-t", "-f", str(config), check=False)
    expect(checked.returncode == 0, f"sshd accepts the configuration ({checked.stderr.strip()[:300]})")
    effective = run("/usr/sbin/sshd", "-T", "-f", str(config), "-C", "user=brain-console,host=ci,addr=127.0.0.1").stdout
    for line in ("allowtcpforwarding local", "permitopen 127.0.0.1:43127", "permitlisten none", "permittty no",
                 "allowstreamlocalforwarding no", "forcecommand /usr/sbin/nologin"):
        expect(line in effective.splitlines(), f"effective policy for brain-console: {line}")
    others = run("/usr/sbin/sshd", "-T", "-f", str(config), "-C", "user=root,host=ci,addr=127.0.0.1").stdout
    expect("allowtcpforwarding yes" in others.splitlines(), "Match all keeps later global directives global")
    sshd_log = open(work / "sshd.log", "wb")
    daemon = subprocess.Popen(["/usr/sbin/sshd", "-D", "-e", "-f", str(config)], stderr=sshd_log)

    def expect_ssh(condition: bool, message: str, result=None) -> None:
        if not condition:
            if result is not None:
                print("ssh rc", result.returncode, (result.stderr or b"")[-600:], flush=True)
            sshd_log.flush()
            print("-- sshd log", (work / "sshd.log").read_text()[-3000:], sep="\n", flush=True)
        expect(condition, message)

    try:
        time.sleep(1.5)
        base = ["ssh", "-F", "/dev/null", "-i", str(work / "client"), "-p", "2222", "-o", "BatchMode=yes",
                "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
                "-o", "ConnectTimeout=10", "brain-console@127.0.0.1"]
        def through(local_port: int, target: str) -> str:
            tunnel = subprocess.Popen([*base, "-N", "-L", f"127.0.0.1:{local_port}:{target}"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            try:
                for _ in range(50):
                    if run("ss", "-ltnH", f"sport = :{local_port}", check=False).stdout.strip():
                        break
                    time.sleep(0.2)
                return run("curl", "-sS", "--max-time", "8", "-o", "/dev/null", "-w", "%{http_code}",
                           "-H", "Host: brain-cloud.localhost:43127", f"http://127.0.0.1:{local_port}/api/health",
                           check=False).stdout.strip()
            finally:
                tunnel.terminate()
                tunnel.wait(timeout=10)

        code = through(43131, "127.0.0.1:43127")
        expect_ssh(code == "200", f"local forward to 127.0.0.1:43127 reaches the console (got {code})")
        code = through(43132, "127.0.0.1:22")
        expect_ssh(code in ("000", ""), f"local forward to any other port is refused (got {code})")
        other = subprocess.run([*base, "-W", "127.0.0.1:22"], input=b"", capture_output=True, timeout=30)
        expect_ssh(other.returncode != 0 and not other.stdout.startswith(b"SSH-"), "stdio forward to another port is refused", other)
        remote = subprocess.run([*base, "-N", "-o", "ExitOnForwardFailure=yes", "-R", "127.0.0.1:45000:127.0.0.1:22"],
                                capture_output=True, timeout=30)
        expect_ssh(remote.returncode != 0, "remote forwarding is refused", remote)
        shell = subprocess.run([*base, "id"], capture_output=True, timeout=30)
        expect_ssh(shell.returncode != 0 and b"uid=" not in shell.stdout, "no command or shell runs for the tunnel account", shell)
        socket_path = work / "fwd.sock"
        local_unix = subprocess.Popen([*base, "-N", "-L", f"{socket_path}:/run/osborn-brain-egress/deepseek.sock"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            for _ in range(50):
                if socket_path.exists():
                    break
                time.sleep(0.2)
            import socket as sockets

            received = b""
            if socket_path.exists():
                with sockets.socket(sockets.AF_UNIX, sockets.SOCK_STREAM) as client:
                    client.settimeout(5)
                    client.connect(str(socket_path))
                    client.sendall(b"{}")
                    try:
                        received = client.recv(64)
                    except OSError:
                        received = b""
            expect_ssh(received == b"", "Unix socket forwarding to the egress relays is refused")
        finally:
            local_unix.terminate()
            local_unix.wait(timeout=10)
    finally:
        daemon.terminate()
        daemon.wait(timeout=10)
        sshd_log.close()


def console(method: str, path: str, body: dict | None = None) -> dict:
    """Operator console call inside the service netns: bootstrap a session, then send with Origin + CSRF."""
    pid = prop("MainPID")
    base = "http://127.0.0.1:43127"
    headers = run("nsenter", "--target", pid, "--net", "--", "curl", "-sS", "--max-time", "5", "-D", "-", "-o", "/dev/null", base + "/").stdout
    cookie = csrf = ""
    for line in headers.splitlines():
        name, _, value = line.partition(":")
        if name.lower() == "set-cookie":
            cookie = value.strip().split(";")[0]
        elif name.lower() == "x-csrf-token":
            csrf = value.strip()
    expect(bool(cookie and csrf), "console session bootstrap")
    command = ["nsenter", "--target", pid, "--net", "--", "curl", "-sS", "--max-time", "10", "-X", method,
               "-H", f"Cookie: {cookie}", "-H", f"x-csrf-token: {csrf}", "-H", f"Origin: {base}"]
    if body is not None:
        command += ["-H", "content-type: application/json", "--data", json.dumps(body)]
    return json.loads(run(*command, base + path).stdout)


def budget_bindings() -> int:
    with sqlite3.connect(f"file:{STATE / 'brain.sqlite'}?mode=ro", uri=True) as db:
        return db.execute("SELECT count(*) FROM events WHERE json_extract(event_json,'$.aggregate_type')='pa_bridge' "
                          "AND json_extract(event_json,'$.payload.decision')='machine_budget_binding'").fetchone()[0]


def verify_configure() -> None:
    """Migration M6: configure_machine.py changes only the worker settings and keeps Brain paused."""
    budget = {
        "id": "ci-budget", "model": "deepseek-flash", "limit_micro_cny": 1_000_000,
        "input_micro_cny_per_million": 2_000_000, "output_micro_cny_per_million": 8_000_000,
        "input_token_ceiling": 1_000_000, "tariff_version": "ci", "tariff_source": "https://example.invalid/tariff",
    }
    budget_file = DATA / "ci-budget.json"
    budget_file.write_text(json.dumps(budget))
    budget_file.chmod(0o600)

    def configure(*args: str) -> tuple[int, dict]:
        done = run(sys.executable, str(CLOUD / "configure_machine.py"), *args, check=False)
        lines = done.stdout.strip().splitlines()
        return done.returncode, (json.loads(lines[-1]) if lines else {"stderr": done.stderr[-500:]})

    settings = ("--max-jobs", "5", "--pending-feedback", "on", "--budget-file", str(budget_file))
    original = (STATE / "config/runtime.json").read_bytes()

    step("4b. configure: dry run checks the new worker settings without touching the service")
    pid = prop("MainPID")
    code, out = configure(*settings, "--dry-run")
    expect(code == 0 and out["status"] == "dry_run_verified" and out["changes"] == ["max_jobs", "pending_feedback", "budget"],
           f"configure dry run ({out})")
    expect((STATE / "config/runtime.json").read_bytes() == original and prop("MainPID") == pid, "dry run changed nothing")

    step("4c. configure: a post-start failure restores config and database (no budget binding kept)")
    # Invisible to the preflight (the running service is untouched): the next start alone is
    # killed a few seconds in, after the new config has been written and the budget bound.
    marker = pathlib.Path("/run/osborn-ci-configure-fail-once")
    marker.write_text("once")
    override = UNITS / "osborn-brain.service.d/99-ci-fail-once.conf"
    override.write_text("[Service]\nExecStartPost=+/bin/sh -c 'if [ -e %s ]; then rm -f %s; "
                        "(sleep 3; kill -9 \"$$MAINPID\") >/dev/null 2>&1 & fi'\n" % (marker, marker))
    run("systemctl", "daemon-reload")
    code, out = configure(*settings)
    expect(code == 1 and out["status"] == "rolled_back_active" and out["trigger"] == "service_not_stable", f"configure rolled back ({out})")
    expect(not marker.exists(), "the injected fault fired exactly once")
    override.unlink()
    run("systemctl", "daemon-reload")
    run("systemctl", "restart", "osborn-brain")
    expect(wait_healthy(), "healthy again after the forced configure failure")
    expect((STATE / "config/runtime.json").read_bytes() == original, "configuration bytes restored")
    expect(budget_bindings() == 0, "the database was restored: no budget binding survived the rollback")
    expect(ir.paused(STATE / "brain.sqlite"), "still paused after the configure rollback")

    step("4d. configure: real change keeps Brain paused, healthy and isolated")
    code, out = configure(*settings)
    expect(code == 0 and out["status"] == "configured_paused" and out["other_containers_unchanged"] is True, f"configured ({out})")
    machine = json.loads((STATE / "config/runtime.json").read_text())["cloud_machine"]
    expect(machine["max_jobs"] == 5 and machine["pending_feedback"] is True and machine["budget"] == budget, "new worker settings in effect")
    expect(wait_healthy() and ir.paused(STATE / "brain.sqlite"), "healthy and still paused after configure")
    expect(budget_bindings() == 1, "the runtime bound itself to the configured budget")
    code, out = configure(*settings)
    expect(code == 0 and out["status"] == "unchanged", f"re-running the same settings is a no-op ({out})")
    budget_file.write_text(json.dumps({**budget, "id": "ci-budget-2"}))
    code, out = configure("--budget-file", str(budget_file))
    expect(code == 2 and out["errors"] == ["budget_immutable"], f"a bound budget cannot be replaced ({out})")
    budget_file.unlink()

    step("4e. budget migration: refused until reconciled after the last start, then migrates and stays paused")
    target = {**budget, "id": "ci-budget-2", "limit_micro_cny": 2_000_000}
    target_file = DATA / "ci-budget-2.json"
    target_file.write_text(json.dumps(target))
    target_file.chmod(0o600)
    migrate = ("--migrate-budget-file", str(target_file), "--carry", "committed", "--evidence", "ci-migration")
    code, out = configure(*migrate, "--dry-run")
    expect(code == 2 and out["errors"] == ["budget_migration_refused"]
           and "budget_migration_reconciliation_required" in out.get("detail", ""), f"migration needs a reconciliation first ({out})")
    # The operator reconciles through the console (inside the service netns), as after any start.
    status = console("GET", "/api/control/status")
    machine = status["machine"]
    committed = machine["budget"]["committed_micro_cny"]
    console("POST", "/api/control/machine-budget-reconcile",
            {"startup": machine["budget_reconciliation"], "expected": committed, "accounted": committed, "evidence": "ci-startup"})
    # After the startup reconciliation (and any paid work), a drained runtime asks for a fresh one.
    machine = console("POST", "/api/control/machine-budget-reconcile-request", {})["machine"]
    expect(bool(machine["budget_reconciliation"]), "a fresh pre-migration reconciliation was issued")
    console("POST", "/api/control/machine-budget-reconcile",
            {"startup": machine["budget_reconciliation"], "expected": committed, "accounted": committed, "evidence": "ci-usage"})
    code, out = configure(*migrate, "--dry-run")
    expect(code == 0 and out["status"] == "dry_run_verified" and out["changes"] == ["budget_migration"]
           and out["migration"]["status"] == "dry_run" and out["migration"]["carried_committed"] == committed,
           f"migration dry run reads the real ledger copy ({out})")
    expect(budget_bindings() == 1, "the dry run wrote nothing")
    code, out = configure(*migrate)
    expect(code == 0 and out["status"] == "configured_paused" and out["migration"]["status"] == "migrated", f"migrated ({out})")
    expect(json.loads((STATE / "config/runtime.json").read_text())["cloud_machine"]["budget"] == target, "runtime uses the new budget")
    expect(budget_bindings() == 2 and wait_healthy() and ir.paused(STATE / "brain.sqlite"), "new binding, healthy and still paused")
    status = console("GET", "/api/control/status")["machine"]
    expect(status["budget"]["budget_id"] == "ci-budget-2" and status["budget"]["committed_micro_cny"] == committed
           and status["budget_reconciliation"], "carried spend, and a fresh startup reconciliation is required")
    code, out = configure(*migrate)
    expect(code == 0 and out["migration"]["status"] == "already_migrated" and budget_bindings() == 2, f"rerun converges ({out})")
    target_file.unlink()


def main(argv: list[str]) -> int:
    if os.geteuid() != 0 or os.environ.get("GITHUB_ACTIONS") != "true":
        raise SystemExit("refusing: CI-only script (root on a GitHub Actions runner)")
    archive, sha256, release_id = pathlib.Path(argv[0]), argv[1], argv[2]
    if hashlib.sha256(archive.read_bytes()).hexdigest() != sha256:
        raise SystemExit("FAILED: archive hash")
    release_a = provision(archive, sha256, release_id)
    release_b = BASE / f"release-ci-b-{release_id[:12]}"
    common = ("--archive", str(archive), "--sha256", sha256, "--release-id", release_id, "--label", "ci-b")

    step("1. drift check against the running units")
    code, out = installer(*common, "--check-drift")
    expect(code == 0 and out["differs"] == [] and out["current_release"] == str(release_a), f"no drift ({out})")

    step("2. dry run stages and verifies release B without switching")
    code, out = installer(*common, "--dry-run")
    expect(code == 0 and out["status"] == "dry_run_verified" and out["reused"] is False, f"dry run verified ({out})")
    expect(str(release_a) in prop("ExecStart"), "Brain still runs release A after the dry run")

    step("3. a post-switch failure rolls back")
    override = UNITS / "osborn-brain.service.d/99-ci-limit.conf"
    override.write_text("[Service]\nLimitFSIZE=16M\n")
    run("systemctl", "daemon-reload")
    code, out = installer(*common)
    expect(code == 1 and out["status"] == "rolled_back_active" and out["trigger"] == "file_size_limit_not_applied", f"rolled back ({out})")
    expect(str(release_a) in prop("ExecStart") and wait_healthy(), "Brain is back on release A and healthy")
    expect(ir.paused(STATE / "brain.sqlite"), "still paused after rollback")
    config = json.loads((STATE / "config/runtime.json").read_text())
    expect(config["dependencies"]["curator"]["package_root"] == f"{release_a}/curator", "configuration restored")
    override.unlink()
    run("systemctl", "daemon-reload")
    run("systemctl", "restart", "osborn-brain")
    expect(wait_healthy(), "healthy again without the forced limit")

    step("4. real upgrade to release B (reusing the dry-run staging)")
    code, out = installer(*common)
    expect(code == 0 and out["status"] == "installed_paused" and out["other_containers_unchanged"] is True, f"installed ({out})")
    expect(str(release_b) in prop("ExecStart") and wait_healthy(), "Brain runs release B and is healthy")
    expect(ir.paused(STATE / "brain.sqlite"), "still paused after the upgrade")
    expect(prop("LimitFSIZE") == str(ir.FILE_SIZE_LIMIT) and prop("MemoryMax") == "2147483648", "resource limits in effect")
    expect(ir.LOGROTATE.read_text() == (CLOUD / "osborn-brain.logrotate").read_text(), "log rotation policy installed")
    rotate = run("logrotate", "--debug", str(ir.LOGROTATE), check=False)
    expect(rotate.returncode == 0, "logrotate accepts the installed policy")
    code, out = installer(*common, "--check-drift")
    expect(code == 0 and out["differs"] == [], f"no drift after the upgrade ({out})")
    code, out = installer(*common)
    expect(code == 2 and out["errors"] == ["release_already_current"], "re-installing the current release is refused")
    with sqlite3.connect(f"file:{STATE / 'brain.sqlite'}?mode=ro", uri=True) as db:
        expect(db.execute("pragma integrity_check").fetchone()[0] == "ok", "database integrity after all steps")
    expect(not list(DATA.glob("install-*")), "no installer scratch data left on the Brain volume")

    verify_configure()

    step("5. console bridge: host loopback reaches the private console; it never starts Brain")
    for name in ("osborn-brain-console.socket", "osborn-brain-console.service"):
        shutil.copy2(CLOUD / name, UNITS / name)
    analyze = run("systemd-analyze", "verify", str(UNITS / "osborn-brain-console.socket"), str(UNITS / "osborn-brain-console.service"), check=False)
    expect(analyze.returncode == 0, f"systemd-analyze accepts the bridge units ({analyze.stderr.strip()[:300]})")
    run("systemctl", "daemon-reload")
    run("systemctl", "enable", "--now", "osborn-brain-console.socket")

    def bridge() -> str:
        return run("curl", "-sS", "--max-time", "5", "-o", "/dev/null", "-w", "%{http_code}", "-H", "Host: brain-cloud.localhost:43127",
                   "http://127.0.0.1:43127/api/health", check=False).stdout.strip()

    expect(bridge() == "200", "host loopback 127.0.0.1:43127 reaches Brain's console as brain-cloud.localhost")
    plain = run("curl", "-sS", "--max-time", "5", "-o", "/dev/null", "-w", "%{http_code}", "-H", "Host: localhost:43127",
                "http://127.0.0.1:43127/api/health", check=False).stdout.strip()
    expect(plain == "403", "the cloud console refuses the local console's hostname")
    listeners = run("ss", "-ltnH").stdout.split("\n")
    expect(not [l for l in listeners if ":43127" in l and "127.0.0.1:43127" not in l], "the bridge listens on host loopback only")
    run("systemctl", "stop", "osborn-brain")
    expect(run("systemctl", "is-active", "osborn-brain-console.socket", check=False).stdout.strip() != "active",
           "the bridge listener goes away with Brain")
    expect(bridge() != "200", "with Brain stopped the bridge refuses")
    time.sleep(2)
    expect(run("systemctl", "is-active", "osborn-brain", check=False).stdout.strip() != "active", "a console connection did not start Brain")
    run("systemctl", "start", "osborn-brain")
    expect(wait_healthy() and bridge() == "200", "starting Brain brings the bridge back")
    run("systemctl", "restart", "osborn-brain")
    expect(wait_healthy() and bridge() == "200", "the bridge survives a Brain restart")
    run("systemctl", "kill", "--signal=SIGKILL", "osborn-brain")
    time.sleep(2)
    expect(run("systemctl", "is-active", "osborn-brain-console.socket", check=False).stdout.strip() != "active"
           and run("systemctl", "is-active", "osborn-brain-console.service", check=False).stdout.strip() != "active",
           "a crashed Brain takes the bridge down with it")
    expect(bridge() != "200", "with Brain crashed the bridge refuses")
    run("systemctl", "start", "osborn-brain")
    expect(wait_healthy() and bridge() == "200", "after a crash, starting Brain restores the bridge in its new namespace")

    step("6. tunnel account: sshd allows only a local forward to the console bridge")
    verify_tunnel_account()

    step("7. backup: daily export through the bridge, pull, Brain verifyBackup, restore drill")
    verify_backup_cycle()
    print("PASS cloud install verification")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
