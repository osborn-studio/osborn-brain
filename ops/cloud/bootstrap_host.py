#!/usr/bin/python3 -I
"""Provision a cloud Brain host from nothing, check a host against that state, restore state.

Generalizes the from-scratch provisioning that lived only in scripts/verify-cloud-install.py.
One ordered list of resources (users, directories, binaries, repository files, rendered units,
operator-supplied credentials, the loop volume, the state tree, unit enablement) drives:

  --check [--with-backup-timer]   read-only; JSON {status, missing, different, extra, info};
                                  exit 0 = no drift, 3 = drift. No lock, no writes, no secret values.
  --dry-run [inputs]              the actions apply would take (validates the bundle); changes nothing
  apply [inputs]                  converge; a second run reports "unchanged" and does nothing
  keygen --out DIR                host: one-time RSA-4096 key + certificate for the operator bundle
  seal --cert C --in F --out F    operator Mac: CMS-encrypt (AES-256, RSA-OAEP-SHA256) to that certificate
  reseal-backup ...               operator Mac: re-encrypt a backup .cms to the one-time host certificate
  restore ...                     host: verify, restore and swap a resealed backup into state/, paused

Inputs: --secrets <bundle.cms> --key-dir <keygen dir>; --archive/--sha256/--release-id/--label
(only when no release is installed); --bun/--claude (only when not installed); --data-size
(only when data.img is missing); --with-backup-timer. Secrets are never generated or embedded:
anything missing refuses the whole run before the first change. Never run by CI against a real host;
see docs/deployment/HOST-REBUILD.md. Pure parts are tested in test_bootstrap_host.py.
"""

from __future__ import annotations

import sys

sys.dont_write_bytecode = True  # --check must not write next to the uploaded tooling either

import argparse  # noqa: E402
import hashlib  # noqa: E402
import importlib.util  # noqa: E402
import json  # noqa: E402
import os  # noqa: E402
import pathlib  # noqa: E402
import pwd  # noqa: E402
import re  # noqa: E402
import shutil  # noqa: E402
import sqlite3  # noqa: E402
import stat  # noqa: E402
import subprocess  # noqa: E402
import tempfile  # noqa: E402
import time  # noqa: E402
import uuid  # noqa: E402
from contextlib import closing  # noqa: E402

P = pathlib.Path
HERE = P(__file__).resolve().parent


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ir = _load("install_release")
bp = _load("backup_pull")
cm = _load("configure_machine")

BASE, DATA, STATE, UNIT_DIR = ir.BASE, ir.DATA, ir.STATE, ir.UNIT_DIR
BRAIN_USER = ir.BRAIN_USER
CONSOLE_USER = "brain-console"
USERS = (BRAIN_USER, *ir.EGRESS_USERS, CONSOLE_USER)
NOLOGIN = "/usr/sbin/nologin"
BUN_VERSION = "1.3.13"
SECRETS_SCHEMA = "osborn-brain-host-secrets/1"
BUNDLE_FIELDS = ("deepseek", "pa_machine", "backup_recipient_cert", "console_public_key", "provider_model", "cloud_machine")
MOUNT_UNIT = r"var-lib-osborn\x2dbrain.mount"
# Verbatim from the live host (2026-10-08 read-only check): the production definition is canonical.
MOUNT_TEXT = (f"[Unit]\nDescription=Brain private bounded data\n[Mount]\nWhat={BASE}/data.img\nWhere={DATA}\n"
              "Type=ext4\nOptions=loop,nodev,nosuid,noexec,nofail\nTimeoutSec=15\n")
# Modes the live host uses and a fresh build reproduces; DATA itself is 0755 live (known deviation).
KNOWN_DEVIATIONS = {str(DATA): {0o755}}
SSHD_DROPIN = "/etc/ssh/sshd_config.d/60-osborn-brain-console.conf"
AUTHORIZED_KEYS = "/etc/ssh/osborn-brain-console/authorized_keys"
SSHD_EXPECTED = (
    "allowtcpforwarding local", "permitopen 127.0.0.1:43127", "permitlisten none", "permittty no",
    "allowstreamlocalforwarding no", "forcecommand /usr/sbin/nologin",
    f"authorizedkeysfile {AUTHORIZED_KEYS}",
)
BRAIN_UNIT = "osborn-brain.service"
TIMER_UNIT = "osborn-brain-backup.timer"
COPIED_UNITS = ("osbornbrain.slice", "osborn-brain-console.socket", "osborn-brain-console.service",
                "osborn-brain-backup.service", TIMER_UNIT)
STATE_LEAVES = ("sources", "artifacts", "receipts", "logs", "config", "backups", "provider-work", "curator-work", "intake")
# Under the service-writable data tree: the sandboxed service reads and removes it (it cannot write /etc).
RESTORE_SESSION = DATA / "control/restore-session.json"
LOCAL_CONSOLE = {"schema_version": 1, "port": 43127, "concurrency": 1}
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SSH_KEY = re.compile(r"^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/]{16,8192}={0,2}$")
DATA_SIZE = re.compile(r"^[1-9][0-9]{0,4}G$")
MACHINE_KEYS = {"owner", "owners", "producer_commit", "max_jobs", "pending_feedback", "budget"}


def is_dynamic_uid(uid: int) -> bool:
    """systemd DynamicUser= range (e.g. the console bridge while it runs): not a real account."""
    return 61184 <= uid <= 65519


class BootstrapError(Exception):
    """A refusal with stable, secret-free codes (args[0] joins them with commas)."""

    def __init__(self, code: str, detail: str = "", errors: list[str] | None = None):
        super().__init__(code)
        self.detail = detail
        self.errors = errors or [code]


def fail(code: str, detail: str = "") -> None:
    raise BootstrapError(code, detail)


# ---------------------------------------------------------------- operator bundle


def _no_duplicates(pairs):
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate key")
    return dict(pairs)


def _relay_accepts(relay, path: str) -> bool:
    previous = os.environ.get("CREDENTIALS_DIRECTORY")
    os.environ["CREDENTIALS_DIRECTORY"] = os.path.dirname(path)
    try:
        relay.read_key(path)
        return True
    except Exception:
        return False
    finally:
        if previous is None:
            os.environ.pop("CREDENTIALS_DIRECTORY", None)
        else:
            os.environ["CREDENTIALS_DIRECTORY"] = previous


def egress_credential_ok(purpose: str, raw: bytes | None = None, path: P | None = None) -> bool:
    """Exactly the relay's own rule (deepseek-egress.py read_key; the production file carries extra
    fields such as platform and saved_at, which it accepts). An installed file is read in place, so
    --check writes nothing; bundle bytes go to a private RAM-backed directory when one exists."""
    relay = _load_egress()
    relay.configure_purpose(purpose)
    if path is not None:
        real = os.path.realpath(path)
        return os.path.basename(real) == relay.CREDENTIAL and _relay_accepts(relay, real)
    ram = "/dev/shm" if os.path.isdir("/dev/shm") else None
    with tempfile.TemporaryDirectory(dir=ram) as temp:
        target = os.path.join(os.path.realpath(temp), relay.CREDENTIAL)
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        return _relay_accepts(relay, target)


def _load_egress():
    spec = importlib.util.spec_from_file_location("deepseek_egress_rules", HERE / "deepseek-egress.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


EGRESS_PURPOSE = {"deepseek": "deepseek", "pa_machine": "pa-machine"}


def _credential_ok(field: str, value) -> bool:
    return isinstance(value, dict) and egress_credential_ok(EGRESS_PURPOSE[field], json.dumps(value).encode())


def _cert_text_ok(value) -> bool:
    if not isinstance(value, str) or len(value) > 16384 or not value.isascii():
        return False
    text = value.strip()
    return text.startswith("-----BEGIN CERTIFICATE-----") and text.endswith("-----END CERTIFICATE-----")


def _machine_ok(value, model) -> bool:
    """The first runtime.json's cloud_machine: legacy scalar owner, or owners[] (spec 7.1), never both."""
    if not isinstance(value, dict) or not set(value) <= MACHINE_KEYS or "producer_commit" not in value:
        return False
    if not (isinstance(value["producer_commit"], str) and re.fullmatch(r"[0-9a-f]{40}", value["producer_commit"])):
        return False
    if "pending_feedback" in value and not isinstance(value["pending_feedback"], bool):
        return False
    if "owners" in value:
        if any(k in value for k in ("owner", "max_jobs", "budget")):
            return False
        try:
            cm.validate_owner_entries(value["owners"], model)
        except cm.ir.InstallError:  # configure_machine loads its own install_release instance
            return False
        return isinstance(value["owners"], list) and 1 <= len(value["owners"]) <= cm.MAX_OWNERS
    if not {"owner", "max_jobs"} <= set(value):
        return False
    if not (isinstance(value["owner"], str) and UUID.match(value["owner"]) and cm.positive_int(value["max_jobs"], 2000)):
        return False
    if "budget" in value:
        try:
            cm.validate_budget(value["budget"])
        except cm.ir.InstallError:
            return False
        if value["budget"]["model"] != model:
            return False
    return True


def validate_bundle(obj) -> dict:
    """Every field is required; nothing else is accepted (fail closed)."""
    if not isinstance(obj, dict):
        fail("secret_bundle_invalid")
    if obj.get("schema") != SECRETS_SCHEMA:
        fail("secret_schema")
    for field in BUNDLE_FIELDS:
        if field not in obj:
            fail(f"secret_missing:{field}")
    unexpected = sorted(set(obj) - {"schema", *BUNDLE_FIELDS})
    if unexpected:
        fail(f"secret_unexpected:{unexpected[0]}")
    checks = {
        "deepseek": lambda v: _credential_ok("deepseek", v),
        "pa_machine": lambda v: _credential_ok("pa_machine", v),
        "backup_recipient_cert": _cert_text_ok,
        "console_public_key": lambda v: isinstance(v, str) and SSH_KEY.match(v) is not None,
        "provider_model": lambda v: v in cm.MODELS,
        "cloud_machine": lambda v: _machine_ok(v, obj["provider_model"]),
    }
    for field in BUNDLE_FIELDS:
        if not checks[field](obj[field]):
            fail(f"secret_invalid:{field}")
    return obj


def parse_bundle(raw: bytes) -> dict:
    try:
        obj = json.loads(raw, object_pairs_hook=_no_duplicates)
    except ValueError:
        fail("secret_bundle_invalid")
    return validate_bundle(obj)


# ---------------------------------------------------------------- one-time key and CMS


def _openssl(*args: str, data: bytes | None = None) -> bytes:
    result = subprocess.run(["openssl", *args], input=data, capture_output=True, timeout=300)
    if result.returncode != 0:
        fail(f"openssl_{args[0]}_failed")
    return result.stdout


KEY_BITS = 4096  # unit tests lower this; the CI drill and real hosts use 4096


def keygen(out: P) -> dict:
    """A one-time RSA-4096 key that never leaves this directory; the operator encrypts to cert.pem."""
    try:
        out.mkdir(mode=0o700)
    except FileExistsError:
        fail("keygen_target_exists")
    os.chmod(out, 0o700)
    old = os.umask(0o077)
    try:
        _openssl("req", "-x509", "-newkey", f"rsa:{KEY_BITS}", "-nodes", "-keyout", str(out / "key.pem"),
                 "-out", str(out / "cert.pem"), "-days", "2", "-subj", "/CN=osborn-brain-host-bootstrap-once")
    finally:
        os.umask(old)
    os.chmod(out / "key.pem", 0o600)
    os.chmod(out / "cert.pem", 0o644)
    return {"status": "key_generated", "cert": str(out / "cert.pem"),
            "cert_sha256": hashlib.sha256((out / "cert.pem").read_bytes()).hexdigest()}


def seal(cert: P, plaintext: bytes) -> bytes:
    return _openssl("cms", "-encrypt", "-binary", "-aes256", "-outform", "DER", "-recip", str(cert),
                    "-keyopt", "rsa_padding_mode:oaep", "-keyopt", "rsa_oaep_md:sha256", data=plaintext)


def open_sealed(cipher: bytes, key_dir: P) -> bytes:
    try:
        return bp.decrypt(cipher, key_dir / "key.pem", key_dir / "cert.pem")
    except bp.PullError:
        fail("decrypt_failed")
        raise AssertionError  # unreachable


def check_plaintext(plaintext: bytes, meta: dict) -> None:
    if len(plaintext) != meta["plaintext_bytes"] or hashlib.sha256(plaintext).hexdigest() != meta["plaintext_sha256"]:
        fail("plaintext_sha256")


def _sidecar(export: P) -> dict:
    try:
        meta = json.loads(export.with_suffix(".json").read_text())
        bp.validate_sidecar(meta)
    except (OSError, ValueError, bp.PullError):
        fail("sidecar_invalid")
    return meta


def reseal_backup(export: P, key: P, cert: P, host_cert: P) -> bytes:
    """Owner side: the export's identical plaintext, now encrypted to the one-time host key only."""
    meta = _sidecar(export)
    cipher = export.read_bytes()
    if hashlib.sha256(cipher).hexdigest() != meta["cipher_sha256"]:
        fail("cipher_sha256")
    try:
        plaintext = bp.decrypt(cipher, key, cert)
    except bp.PullError:
        fail("decrypt_failed")
    check_plaintext(plaintext, meta)
    return seal(host_cert, plaintext)


# ---------------------------------------------------------------- runtime configuration


def runtime_config(machine: dict, model: str, release: str, uid: int, python: tuple[str, str],
                   bun_version: str, claude_version: str, pins: dict) -> dict:
    """The first runtime.json (same shape the CI provisioner used); later owned by the installers."""
    return {
        "schema_version": 1,
        "service": {"label": "com.osborn.brain-local", "uid": uid, "port": 43127},
        "runtime_root": str(STATE),
        "source_roots": [str(DATA / "intake")],
        "cloud_machine": json.loads(json.dumps(machine)),
        "provider": {"kind": "deepseek-api", "model": model, "transport": "unix-egress"},
        "dependencies": {
            "bun": {"path": str(BASE / "bin/bun"), "version": bun_version},
            "claude": {"path": str(BASE / "bin/claude"), "version": claude_version},
            "python": {"path": python[0], "version": python[1]},
            "curator": {
                "package_root": f"{release}/curator",
                "release_manifest": f"{release}/curator-release/release.json",
                "version": pins["version"],
                "release_digest": pins["release_digest"],
            },
        },
    }


def runtime_problems(config, release: str | None, uid: int | None) -> list[str]:
    """Invariants of an installed runtime.json (its bytes legitimately change after bootstrap)."""
    if not isinstance(config, dict) or config.get("runtime_root") != str(STATE):
        return ["config_runtime_root"]
    def obj(value) -> dict:
        return value if isinstance(value, dict) else {}

    problems = []
    provider = obj(config.get("provider"))
    if provider.get("kind") != "deepseek-api" or provider.get("transport") != "unix-egress":
        problems.append("config_provider")
    if not isinstance(config.get("cloud_machine"), dict):
        problems.append("config_cloud_machine")
    elif "owners" in config["cloud_machine"]:
        try:
            if any(k in config["cloud_machine"] for k in ("owner", "max_jobs", "budget")):
                raise cm.ir.InstallError("owners_mixed_forms")
            cm.validate_owner_entries(config["cloud_machine"]["owners"], provider.get("model"))
        except cm.ir.InstallError:
            problems.append("config_owners")
    roots = config.get("source_roots")
    if not (isinstance(roots, list) and len(roots) == 1 and isinstance(roots[0], str)):
        problems.append("config_source_roots")  # runtime.ts: a cloud machine has exactly one
    if uid is not None and obj(config.get("service")).get("uid") != uid:
        problems.append("config_service_uid")
    deps = obj(config.get("dependencies"))
    if obj(deps.get("bun")).get("path") != str(BASE / "bin/bun"):
        problems.append("config_bun")
    if obj(deps.get("claude")).get("path") != str(BASE / "bin/claude"):
        problems.append("config_claude")
    if release is not None and obj(deps.get("curator")).get("package_root") != f"{release}/curator":
        problems.append("config_curator_release")
    return problems


def local_console_problems(config) -> list[str]:
    """validateRuntimeConfig (src/local-console/runtime.ts) accepts exactly this object."""
    return [] if config == LOCAL_CONSOLE and all(type(config[k]) is int for k in config) else ["local_console_invalid"]


def _json_problems(check):
    def run(raw: bytes) -> list[str]:
        try:
            return check(json.loads(raw))
        except ValueError:
            return check(None)
    return run


def repo_cloud_files() -> dict[str, str]:
    names = (*ir.CLOUD_FILES, *COPIED_UNITS, "backup_export.py", "sshd-osborn-brain-console.conf",
             "console-tunnel.authorized_keys.in")
    return {name: (HERE / name).read_text() for name in names}


def render_authorized_keys(template: str, public_key: str) -> str:
    if template.count("@PUBLIC_KEY@") != 1:
        fail("invalid_template")
    return template.replace("@PUBLIC_KEY@", public_key)


# ---------------------------------------------------------------- engine


class Layout:
    """Maps logical host paths under a root (tests use a temporary directory)."""

    def __init__(self, root: P = P("/")):
        self.root = P(root)

    def p(self, logical) -> P:
        return self.root / str(logical).lstrip("/")


class Archive:
    def __init__(self, path: P, sha256: str, release_id: str, label: str):
        self.path, self.sha256, self.release_id, self.label = P(path), sha256, release_id, label


class Inputs:
    def __init__(self, bundle: dict | None = None, archive: Archive | None = None, bun: P | None = None,
                 claude: P | None = None, data_size: str | None = None, with_backup_timer: bool = False):
        self.bundle, self.archive, self.bun, self.claude = bundle, archive, bun, claude
        self.data_size, self.with_backup_timer = data_size, with_backup_timer


class Context:
    def __init__(self, layout: Layout, host, cloud: dict):
        self.layout, self.host, self.cloud = layout, host, cloud


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _file_sha(path: P) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _lstat(path: P):
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


class Env:
    def __init__(self, ctx: Context, inputs: Inputs, mode: str):
        self.ctx, self.inputs, self.mode = ctx, inputs, mode
        self.host = ctx.host
        self.actions: list[dict] = []
        self.missing: list[dict] = []
        self.different: list[dict] = []
        self.units_changed = False
        self.sshd_changed = False
        self.sshd_previous = None
        self.restart_required: list[str] = []
        self.deviations: list[dict] = []
        self.fresh_volume = False  # data.img created in this run: build to the strict modes
        self.started: set[str] = set()
        self.archive_data = None
        self.release, self.release_installed = self._release()

    def p(self, logical) -> P:
        return self.ctx.layout.p(logical)

    def _release(self) -> tuple[str | None, bool]:
        dropin = self.p(UNIT_DIR / "osborn-brain.service.d/30-deepseek.conf")
        if dropin.is_file() and not dropin.is_symlink():
            try:
                return ir.release_dir_from_dropin(dropin.read_text()), True
            except ir.InstallError:
                return None, True
        archive = self.inputs.archive
        if archive is None:
            return None, False
        try:
            ir.check_label(archive.label)
            ir.check_release_id(archive.release_id)
        except ir.InstallError as error:
            fail(error.args[0])
        return f"{BASE}/release-{archive.label}-{archive.release_id[:12]}", False

    def ids(self, owner: str) -> tuple[int, int] | None:
        info = self.host.user(owner)
        return None if info is None else (info["uid"], info["gid"])

    def uid(self) -> int | None:
        ids = self.ids(BRAIN_USER)
        return None if ids is None else ids[0]

    def data_ready(self) -> bool:
        info = self.host.mount_info(str(DATA))
        return bool(info and info["source"].startswith("/dev/loop") and info["fstype"] == "ext4"
                    and info["backfile"] == str(BASE / "data.img"))

    def act(self, action: dict, effect) -> None:
        self.actions.append(action)
        if self.mode == "apply":
            effect()

    def issue(self, bucket: str, **item) -> None:
        (self.missing if bucket == "missing" else self.different).append(item)


class User:
    def __init__(self, name: str, star: bool = False):
        self.name, self.star = name, star

    def run(self, env: Env) -> None:
        info = env.host.user(self.name)
        if info is None:
            if env.mode == "check":
                env.issue("missing", kind="user", name=self.name)
                return
            env.act({"action": "create_user", "name": self.name}, lambda: env.host.add_user(self.name))
            if self.star:
                env.act({"action": "unlock_user", "name": self.name}, lambda: env.host.set_password_star(self.name))
            return
        if not env.host.is_system_uid(info["uid"]):
            if env.mode == "check":
                env.issue("different", kind="user", name=self.name, field="system", expected="system uid", actual=info["uid"])
            else:
                fail(f"user_not_system:{self.name}")
        if info["shell"] != NOLOGIN:
            if env.mode == "check":
                env.issue("different", kind="user", name=self.name, field="shell", expected=NOLOGIN, actual=info["shell"])
            else:
                env.act({"action": "set_shell", "name": self.name}, lambda: env.host.set_shell(self.name, NOLOGIN))
        if self.star and info.get("password") not in (None, "*"):
            if env.mode == "check":
                env.issue("different", kind="user", name=self.name, field="password", expected="*", actual="other")
            else:
                env.act({"action": "unlock_user", "name": self.name}, lambda: env.host.set_password_star(self.name))


class Node:
    """Shared mode/owner handling for directories and files."""

    under_data = False

    def __init__(self, path, mode: int, owner: str):
        self.path, self.mode, self.owner = str(path), mode, owner

    def fix_meta(self, env: Env, info) -> None:
        actual = info.st_mode & 0o7777
        if actual != self.mode and actual in KNOWN_DEVIATIONS.get(self.path, ()) and not env.fresh_volume:
            # Accepted on production; tightening it is an owner-approved step, never done here.
            env.deviations.append({"path": self.path, "field": "mode", "expected": f"{self.mode:04o}", "actual": f"{actual:04o}"})
        elif actual != self.mode:
            if env.mode == "check":
                env.issue("different", kind=self.kind, path=self.path, field="mode",
                          expected=f"{self.mode:04o}", actual=f"{info.st_mode & 0o7777:04o}")
            else:
                env.act({"action": "chmod", "path": self.path, "mode": f"{self.mode:04o}"},
                        lambda: os.chmod(env.p(self.path), self.mode))
        ids = env.ids(self.owner)
        if ids is not None and (info.st_uid, info.st_gid) != ids:
            if env.mode == "check":
                env.issue("different", kind=self.kind, path=self.path, field="owner",
                          expected=self.owner, actual=f"{info.st_uid}:{info.st_gid}")
            else:
                env.act({"action": "chown", "path": self.path, "owner": self.owner},
                        lambda: os.chown(env.p(self.path), *env.ids(self.owner), follow_symlinks=False))


class Dir(Node):
    kind = "dir"

    def __init__(self, path, mode: int, owner: str = "root", under_data: bool = False):
        super().__init__(path, mode, owner)
        self.under_data = under_data

    def run(self, env: Env) -> None:
        path = env.p(self.path)
        info = _lstat(path)
        if info is None:
            if env.mode == "check":
                env.issue("missing", kind="dir", path=self.path)
                return

            def make():
                path.mkdir(mode=self.mode)
                os.chmod(path, self.mode)
                os.chown(path, *env.ids(self.owner))
            env.act({"action": "mkdir", "path": self.path}, make)
            return
        if not stat.S_ISDIR(info.st_mode):
            if env.mode == "check":
                env.issue("different", kind="dir", path=self.path, field="type", expected="directory", actual="other")
                return
            fail(f"unsafe_path:{self.path}")
        self.fix_meta(env, info)


class File(Node):
    """policy: exact (bytes match), operator (bytes from the bundle only), create_only (written once)."""

    kind = "file"

    def __init__(self, path, mode: int, owner: str, body, policy: str = "exact", problems=None,
                 under_data: bool = False, unit: bool = False, sshd: bool = False, secret: bool = False):
        super().__init__(path, mode, owner)
        self.body, self.policy, self.problems = body, policy, problems
        self.under_data, self.unit, self.sshd, self.secret = under_data, unit, sshd, secret

    def content(self, env: Env) -> bytes | None:
        value = self.body(env) if callable(self.body) else self.body
        return value.encode() if isinstance(value, str) else value

    def write(self, env: Env, body: bytes) -> None:
        path = env.p(self.path)
        if self.sshd:
            # Kept so a drop-in sshd rejects can be reverted: a retry then rewrites and reloads it.
            env.sshd_previous = (path, path.read_bytes() if _lstat(path) is not None else None, self.mode)
        ir.replace_atomic(path, body, self.mode, env.ids(self.owner))
        if self.unit:
            env.units_changed = True
        if self.sshd:
            env.sshd_changed = True

    def run(self, env: Env) -> None:
        path = env.p(self.path)
        info = _lstat(path)
        body = self.content(env)
        if info is None:
            if env.mode == "check":
                env.issue("missing", kind="file", path=self.path)
                return
            if body is None and env.mode == "apply":
                fail(f"input_missing:{self.path}")
            env.act({"action": "write", "path": self.path, "reason": "missing"},
                    lambda: self.write(env, body))
            if env.mode == "plan":
                env.units_changed = env.units_changed or self.unit
                env.sshd_changed = env.sshd_changed or self.sshd
            return
        if not stat.S_ISREG(info.st_mode):
            if env.mode == "check":
                env.issue("different", kind="file", path=self.path, field="type", expected="file", actual="other")
                return
            fail(f"unsafe_path:{self.path}")
        current = path.read_bytes()
        if self.policy == "create_only" or (self.policy == "operator" and env.mode == "check"):
            problems = self.problems(current) if self.problems else []
            if problems and env.mode == "check":
                env.issue("different", kind="file", path=self.path, field="content", problems=problems)
        elif body is not None and current != body:
            if env.mode == "check":
                env.issue("different", kind="file", path=self.path, field="content", expected=_sha(body), actual=_sha(current))
            else:
                env.act({"action": "write", "path": self.path, "reason": "content"}, lambda: self.write(env, body))
                if env.mode == "plan":
                    env.units_changed = env.units_changed or self.unit
                    env.sshd_changed = env.sshd_changed or self.sshd
                return
        elif body is None and self.policy == "exact" and env.mode == "check":
            env.issue("different", kind="file", path=self.path, field="content", expected="unrenderable", actual=_sha(current))
        self.fix_meta(env, info)


class Binary(Node):
    kind = "file"

    def __init__(self, path, source_attr: str):
        super().__init__(path, 0o555, "root")
        self.source_attr = source_attr

    def run(self, env: Env) -> None:
        path = env.p(self.path)
        info = _lstat(path)
        source = getattr(env.inputs, self.source_attr)

        def install():
            temp = path.with_name(f".{path.name}.install-{uuid.uuid4().hex}")
            shutil.copyfile(source, temp)
            os.chmod(temp, self.mode)
            os.chown(temp, *env.ids(self.owner))
            os.replace(temp, path)
        if info is None:
            if env.mode == "check":
                env.issue("missing", kind="file", path=self.path)
                return
            env.act({"action": "install_binary", "path": self.path}, install)
            return
        if not stat.S_ISREG(info.st_mode):
            if env.mode == "check":
                env.issue("different", kind="file", path=self.path, field="type", expected="file", actual="other")
                return
            fail(f"unsafe_path:{self.path}")
        if env.mode != "check" and source is not None and _file_sha(P(source)) != _file_sha(path):
            env.act({"action": "install_binary", "path": self.path, "reason": "content"}, install)
            return
        self.fix_meta(env, info)


class Release:
    def run(self, env: Env) -> None:
        if env.release is None:
            if env.mode == "check":
                env.issue("missing", kind="release", path=str(BASE / "release-*"))
                return
            fail("release_required")
        path = env.p(env.release)
        info = _lstat(path)
        if info is None:
            if env.mode == "check":
                env.issue("missing", kind="release", path=env.release)
                return
            if env.release_installed:
                fail("release_missing")

            def stage():
                data, members, _ = env.archive_data
                ids = env.ids(BRAIN_USER)
                env.host.stage_release(data, members, path, *ids)
            env.act({"action": "stage_release", "path": env.release}, stage)
            return
        ids = env.ids(BRAIN_USER)
        if not stat.S_ISDIR(info.st_mode) or (ids and info.st_uid != ids[0]) or info.st_mode & 0o222:
            if env.mode == "check":
                env.issue("different", kind="release", path=env.release, field="owner_or_mode",
                          expected=f"{BRAIN_USER}, read-only", actual=f"{info.st_uid} {info.st_mode & 0o7777:04o}")
            else:
                fail("release_dir_unsafe")


class Image(Node):
    kind = "file"

    def __init__(self):
        super().__init__(BASE / "data.img", 0o600, "root")

    def run(self, env: Env) -> None:
        path = env.p(self.path)
        info = _lstat(path)
        if info is None:
            if env.mode == "check":
                env.issue("missing", kind="file", path=self.path)
                return
            size = env.inputs.data_size
            env.fresh_volume = True
            env.act({"action": "make_image", "path": self.path, "size": size}, lambda: env.host.make_image(path, size))
            return
        if not stat.S_ISREG(info.st_mode):
            if env.mode == "check":
                env.issue("different", kind="file", path=self.path, field="type", expected="file", actual="other")
                return
            fail(f"unsafe_path:{self.path}")
        self.fix_meta(env, info)


class Reload:
    def __init__(self, report: bool = True):
        self.report = report

    def run(self, env: Env) -> None:
        if env.mode == "check":
            if self.report:
                for unit in managed_unit_names():
                    if env.host.need_reload(unit):
                        env.issue("different", kind="unit_state", unit=unit, field="need_daemon_reload", expected="no", actual="yes")
            return
        if env.units_changed or (env.mode == "apply" and any(env.host.need_reload(u) for u in managed_unit_names())):
            env.act({"action": "daemon_reload"}, env.host.daemon_reload)
            env.units_changed = False


class VerifyRelease:
    """The release bootstrap chose from the archive must carry exactly the requested id (Brain's own
    validateRelease, as install_release.py does) before the service points at it or starts."""

    def run(self, env: Env) -> None:
        if env.mode != "apply" or env.release_installed:
            return
        try:
            env.host.verify_release(env.p(env.release), env.inputs.archive.release_id, *env.ids(BRAIN_USER))
        except ir.InstallError as error:
            fail(error.args[0], error.detail)


class Mount:
    def run(self, env: Env) -> None:
        if env.data_ready():
            return
        if env.host.mount_info(str(DATA)) is not None:
            if env.mode == "check":
                env.issue("different", kind="mount", unit=MOUNT_UNIT, field="source", expected=f"loop {BASE}/data.img", actual="other")
                return
            fail("mount_foreign")
        if env.mode == "check":
            env.issue("missing", kind="mount", unit=MOUNT_UNIT)
            return

        def mount():
            point = env.p(DATA)
            if _lstat(point) is None:
                point.mkdir(mode=0o755)
            env.host.start(MOUNT_UNIT)
            if not env.data_ready():
                fail("mount_failed")
        env.act({"action": "start", "unit": MOUNT_UNIT}, mount)


class Sshd:
    def run(self, env: Env) -> None:
        if env.mode == "check":
            lines = env.host.sshd_effective(CONSOLE_USER)
            if lines is None:
                env.issue("different", kind="sshd", unit="sshd", field="effective", expected="verifiable", actual="sshd -T failed")
                return
            absent = [line for line in SSHD_EXPECTED if line not in lines]
            if absent:
                env.issue("different", kind="sshd", unit="sshd", field="effective", expected=absent, actual="absent")
            return
        if not env.sshd_changed:
            return

        def revert():
            # Undo the drop-in so the next apply rewrites it and reloads again.
            if env.sshd_previous is not None:
                path, previous, mode = env.sshd_previous
                if previous is None:
                    path.unlink(missing_ok=True)
                else:
                    ir.replace_atomic(path, previous, mode, env.ids("root"))

        def reload():
            error = env.host.sshd_test()
            if error is not None:
                revert()
                fail("sshd_config_invalid", error)
            # sshd keeps the first value it reads: an earlier matching rule can silently override the
            # drop-in, so require the effective policy before reloading.
            lines = env.host.sshd_effective(CONSOLE_USER) or set()
            if any(line not in lines for line in SSHD_EXPECTED):
                revert()
                fail("sshd_policy_not_effective")
            try:
                env.host.reload_ssh()
            except (BootstrapError, ir.InstallError) as failure:
                revert()
                fail("ssh_reload_failed", getattr(failure, "detail", ""))
        env.act({"action": "reload_ssh"}, reload)


class UnitState:
    def __init__(self, unit: str, enable: bool = True, active: bool = True):
        self.unit, self.enable, self.active = unit, enable, active

    def run(self, env: Env) -> None:
        enabled, active = env.host.unit_state(self.unit)
        if self.enable and enabled != "enabled":
            if env.mode == "check":
                env.issue("different", kind="unit_state", unit=self.unit, field="enabled", expected="enabled", actual=enabled)
            else:
                env.act({"action": "enable", "unit": self.unit}, lambda: env.host.enable(self.unit))
        if self.active and active != "active":
            if env.mode == "check":
                env.issue("different", kind="unit_state", unit=self.unit, field="active", expected="active", actual=active)
            else:
                def start():
                    env.host.start(self.unit)
                    env.started.add(self.unit)
                env.act({"action": "start", "unit": self.unit}, start)


def configured_source_roots(env: Env) -> list[str]:
    """The intake directories the installed runtime.json names; a fresh build uses DATA/intake."""
    try:
        roots = json.loads(env.p(STATE / "config/runtime.json").read_text()).get("source_roots")
    except (OSError, ValueError, AttributeError):
        return [str(DATA / "intake")]
    if isinstance(roots, list) and roots and all(isinstance(r, str) and r.startswith("/") for r in roots):
        return roots
    return [str(DATA / "intake")]


class SourceRoots:
    """runtime.ts requires the single cloud source root to exist as a private directory; it is
    created only on the Brain volume, and only the roots the configuration actually names."""

    under_data = True

    def run(self, env: Env) -> None:
        for root in configured_source_roots(env):
            if not on_brain_volume(env, root):
                # runtime.json is Brain-writable: never chmod/chown a path it names off the volume.
                if env.mode == "check":
                    env.issue("different", kind="dir", path=root, field="location",
                              expected="a directory on the Brain volume", actual="outside")
                    continue
                fail("source_root_outside_volume")
            Dir(root, 0o700, BRAIN_USER, under_data=True).run(env)


def on_brain_volume(env: Env, root: str) -> bool:
    """A normalized path strictly below DATA with no symlink in any component."""
    normal = os.path.normpath(root)
    if normal != root or not normal.startswith(str(DATA) + "/"):
        return False
    volume = os.path.realpath(env.p(DATA))
    return os.path.realpath(env.p(root)) == os.path.join(volume, os.path.relpath(normal, str(DATA)))


class Activation:
    """A unit file changed under a running unit takes effect only after a restart, which bootstrap
    never does on its own: report it instead of claiming convergence."""

    def run(self, env: Env) -> None:
        for unit in managed_unit_names():
            paths = [env.p(UNIT_DIR / unit)]
            dropins = env.p(UNIT_DIR / f"{unit}.d")
            if dropins.is_dir():
                paths += sorted(dropins.iterdir())
            if unit == BRAIN_UNIT:  # a running process keeps executing the replaced binaries' old inodes
                paths += [env.p(BASE / "bin/bun"), env.p(BASE / "bin/claude"),
                          env.p(STATE / "config/runtime.json"), env.p(STATE / "config/local-console.json")]
            if env.host.restart_pending(unit, paths):
                if env.mode == "check":
                    env.issue("different", kind="unit_state", unit=unit, field="restart_pending",
                              expected="running the installed definition", actual="older")
                else:
                    env.restart_required.append(unit)


class Health:
    def run(self, env: Env) -> None:
        # Every apply, not only the one that started Brain: a retry must never report success
        # while the running Brain is unhealthy.
        if env.mode == "apply" and not env.host.wait_healthy():
            fail("brain_not_healthy")


def managed_unit_names() -> list[str]:
    return [*(n for n in (*ir.MANAGED_UNITS, *ir.VERIFIED_EGRESS) if "/" not in n), *COPIED_UNITS, MOUNT_UNIT]


def unit_bodies(env: Env) -> dict[str, str | None]:
    """Unit path (relative to /etc/systemd/system) -> expected text (None when not renderable yet)."""
    cloud = env.ctx.cloud
    uid = env.uid()
    rendered: dict[str, str | None]
    if uid is not None and env.release is not None:
        rendered = dict(ir.render_units(cloud, uid, env.release))
    else:
        rendered = {name: None for name in (*ir.MANAGED_UNITS, *ir.VERIFIED_EGRESS)}
        if env.release is None and uid is not None:
            full = ir.render_units(cloud, uid, f"{BASE}/release-x-000000000000")
            for name in rendered:
                if name != "osborn-brain.service.d/30-deepseek.conf":
                    rendered[name] = full[name]
    for name in COPIED_UNITS:
        rendered[name] = cloud[name]
    rendered[MOUNT_UNIT] = MOUNT_TEXT
    return rendered


def resources(env: Env) -> list:
    cloud, bundle = env.ctx.cloud, env.inputs.bundle

    def secret(field: str, serialize):
        return lambda _env: None if bundle is None else serialize(bundle[field])

    def credential_problems(field, logical):
        # Validated in place (never copied): the installed file is what the relay will read.
        return lambda _raw: [] if egress_credential_ok(EGRESS_PURPOSE[field], path=env.p(logical)) else ["credential_invalid"]

    def runtime_body(e: Env):
        # A plan only needs to know the file will be written; its inputs (staged release, installed
        # binaries) may not exist until apply has run the earlier steps.
        if e.mode == "plan" or bundle is None or e.release is None or e.uid() is None:
            return None
        pins = json.loads(e.p(f"{e.release}/config/local-curator-package.json").read_text())
        host = e.host
        config = runtime_config(bundle["cloud_machine"], bundle["provider_model"], e.release, e.uid(), host.python(),
                                host.tool_version(e.p(BASE / "bin/bun"), "bun"),
                                host.tool_version(e.p(BASE / "bin/claude"), "claude"), pins)
        return json.dumps(config)

    units = []

    def unit_file(name: str):
        return File(UNIT_DIR / name, 0o644, "root", lambda e, n=name: unit_bodies(e)[n], unit=True)

    pointer = "osborn-brain.service.d/30-deepseek.conf"  # written only after VerifyRelease
    for name in (*ir.MANAGED_UNITS, *ir.VERIFIED_EGRESS, *COPIED_UNITS, MOUNT_UNIT):
        if name != pointer:
            units.append(unit_file(name))

    keys_problems = lambda raw: [] if re.fullmatch(  # noqa: E731
        re.escape(cloud["console-tunnel.authorized_keys.in"].split("@PUBLIC_KEY@")[0]) + r"\S+ \S+"
        + re.escape(cloud["console-tunnel.authorized_keys.in"].split("@PUBLIC_KEY@")[1]), raw.decode(errors="replace")) else ["format_invalid"]

    plan = [
        *(User(name, star=(name == CONSOLE_USER)) for name in USERS),
        Dir("/opt", 0o755),
        Dir(BASE, 0o755), Dir(BASE / "bin", 0o755), Dir(BASE / "egress", 0o755), Dir(BASE / "backup", 0o755),
        Dir("/etc/osborn-brain", 0o700), Dir("/var/backups/osborn-brain", 0o700),
        Dir("/etc/ssh/sshd_config.d", 0o755), Dir("/etc/ssh/osborn-brain-console", 0o755),
        Dir(UNIT_DIR / "osborn-brain.service.d", 0o700),
        Binary(BASE / "bin/bun", "bun"), Binary(BASE / "bin/claude", "claude"),
        Release(),
        File(BASE / "egress/deepseek-egress.py", 0o444, "root", cloud["deepseek-egress.py"]),
        File(BASE / "backup/backup_export.py", 0o644, "root", cloud["backup_export.py"]),
        File(ir.LOGROTATE, 0o644, "root", cloud["osborn-brain.logrotate"]),
        File(SSHD_DROPIN, 0o644, "root", cloud["sshd-osborn-brain-console.conf"], sshd=True),
        File("/etc/osborn-brain/deepseek.json", 0o600, "root", secret("deepseek", lambda v: json.dumps(v, sort_keys=True)),
             policy="operator", problems=credential_problems("deepseek", "/etc/osborn-brain/deepseek.json"), secret=True),
        File("/etc/osborn-brain/pa-machine.json", 0o600, "root", secret("pa_machine", lambda v: json.dumps(v, sort_keys=True)),
             policy="operator", problems=credential_problems("pa_machine", "/etc/osborn-brain/pa-machine.json"), secret=True),
        File("/etc/osborn-brain/backup-recipient.pem", 0o644, "root", secret("backup_recipient_cert", str),
             policy="operator", problems=lambda raw: [] if env.host.cert_ok(raw) else ["certificate_invalid"]),
        File(AUTHORIZED_KEYS, 0o644, "root",
             secret("console_public_key", lambda v: render_authorized_keys(cloud["console-tunnel.authorized_keys.in"], v)),
             policy="operator", problems=keys_problems),
        Image(),
        *units,
        Reload(),
        Sshd(),
        Mount(),
        Dir(DATA, 0o700, BRAIN_USER, under_data=True),
        SourceRoots(),
        Dir(STATE, 0o700, BRAIN_USER, under_data=True),
        *(Dir(STATE / leaf, 0o700, BRAIN_USER, under_data=True) for leaf in STATE_LEAVES),
        # Per-user sealing (spec 7.4): keys, erase operations and the control socket live OUTSIDE the
        # state tree, so no backup, export or HOST-REBUILD archive can carry them.
        *(Dir(DATA / leaf, 0o700, BRAIN_USER, under_data=True)
          for leaf in ("user-keys", "erase-ops", "control", "escrow", "escrow/user-keys", "escrow/spool",
                       "escrow/spool/requests", "escrow/spool/receipts", "escrow/spool/ops")),
        # A service-readable copy of the (public) backup certificate: escrow encryption and receipt checks.
        File(DATA / "escrow/backup-recipient.pem", 0o644, BRAIN_USER, secret("backup_recipient_cert", str),
             policy="operator", under_data=True, problems=lambda raw: [] if env.host.cert_ok(raw) else ["certificate_invalid"]),
        File(STATE / "config/runtime.json", 0o600, BRAIN_USER, runtime_body, policy="create_only", under_data=True,
             problems=_json_problems(lambda v: runtime_problems(v, env.release, env.uid()))),
        File(STATE / "config/local-console.json", 0o600, BRAIN_USER, json.dumps(LOCAL_CONSOLE), policy="create_only",
             under_data=True, problems=_json_problems(local_console_problems)),
        *(File(STATE / "logs" / name, 0o600, BRAIN_USER, b"", policy="create_only", under_data=True)
          for name in ("service.stdout.log", "service.stderr.log")),
        VerifyRelease(),
        unit_file(pointer),
        Reload(report=False),
        UnitState("osborn-brain-egress.socket"),
        UnitState("osborn-brain-pa-egress.socket"),
        UnitState(BRAIN_UNIT),
        UnitState("osborn-brain-console.socket"),
        Activation(),
        Health(),
    ]
    if env.inputs.with_backup_timer:
        plan.append(UnitState(TIMER_UNIT))
    return plan


def expected_paths(items: list) -> set[str]:
    return {i.path for i in items if isinstance(i, (Node,))}


def extras(env: Env, items: list) -> list[dict]:
    """Anything in Brain's namespaces the expected state does not name (never removed by apply)."""
    known = expected_paths(items)
    found: list[dict] = []

    def scan(directory, match=lambda name: True, kind="file", recurse=False):
        root = env.p(directory)
        if not root.is_dir():
            return
        for child in sorted(root.iterdir()):
            if not match(child.name):
                continue
            logical = f"{directory}/{child.name}"
            if child.is_dir() and not child.is_symlink():
                if child.name.endswith((".wants", ".requires")):
                    continue
                if logical in known:
                    if recurse:
                        scan(logical, kind=kind)
                    continue
                children = [c for c in child.iterdir()]
                if recurse and children:
                    scan(logical, kind=kind)
                    continue
            if logical not in known:
                found.append({"kind": kind, "path": logical})

    scan(str(UNIT_DIR), lambda n: n.startswith(("osborn-brain", "osbornbrain", "var-lib-osborn")), "unit", recurse=True)
    scan("/etc/osborn-brain")
    for leaf in ("bin", "egress", "backup"):
        scan(f"{BASE}/{leaf}")
    scan("/etc/ssh/sshd_config.d", lambda n: "osborn" in n)
    scan("/etc/ssh/osborn-brain-console")
    for name in env.host.list_users():
        if (name.startswith("osborn-brain") or name == CONSOLE_USER) and name not in USERS:
            found.append({"kind": "user", "name": name})
    return found


def _run(env: Env) -> list:
    items = resources(env)
    ready = env.data_ready()
    summarized = False
    for item in items:
        if getattr(item, "under_data", False) and not ready and env.mode != "apply":
            if env.mode == "plan" and not summarized:
                env.actions.append({"action": "populate_state", "path": str(DATA)})
                summarized = True
            continue
        if isinstance(item, Mount):
            item.run(env)
            ready = env.data_ready() if env.mode != "plan" else ready
            continue
        item.run(env)
    return items


def check(ctx: Context, with_backup_timer: bool = False) -> dict:
    env = Env(ctx, Inputs(with_backup_timer=with_backup_timer), "check")
    items = _run(env)
    extra = extras(env, items)
    base = ctx.layout.p(BASE)
    report = {
        "status": "drift" if env.missing or env.different or extra else "no_drift",
        "missing": env.missing,
        "different": env.different,
        "extra": extra,
        "info": {
            "release": env.release,
            "releases": sorted(p.name for p in base.iterdir() if p.name.startswith("release-")) if base.is_dir() else [],
            "data_mounted": env.data_ready(),
            "known_deviations": env.deviations,
            "backup_timer": dict(zip(("enabled", "active"), ctx.host.unit_state(TIMER_UNIT))),
        },
    }
    if not env.data_ready():
        report["info"]["skipped"] = f"{DATA} is not mounted from data.img; the state tree was not inspected"
    return report


def preflight(env: Env) -> None:
    """Every refusal at once, before the first change."""
    errors: list[str] = []
    host, inputs = env.host, env.inputs
    exists = lambda logical: _lstat(env.p(logical)) is not None  # noqa: E731
    if inputs.bundle is None:
        targets = {"deepseek": "/etc/osborn-brain/deepseek.json", "pa_machine": "/etc/osborn-brain/pa-machine.json",
                   "backup_recipient_cert": "/etc/osborn-brain/backup-recipient.pem",
                   "console_public_key": AUTHORIZED_KEYS}
        errors += [f"secret_missing:{field}" for field, path in targets.items() if not exists(path)]
        if not env.data_ready() or not exists(STATE / "config/runtime.json"):
            errors.append("secret_missing:cloud_machine")
    elif not host.cert_ok(inputs.bundle["backup_recipient_cert"].encode()):
        errors.append("secret_invalid:backup_recipient_cert")
    recorded = {}
    config_path = env.p(STATE / "config/runtime.json")
    if env.data_ready() and config_path.is_file():
        try:
            deps = json.loads(config_path.read_text()).get("dependencies") or {}
            recorded = {k: (deps.get(k) or {}).get("version") for k in ("bun", "claude")}
        except (ValueError, AttributeError):
            recorded = {}
    for kind in ("bun", "claude"):
        source = getattr(inputs, kind)
        if source is None:
            if not exists(BASE / "bin" / kind):
                errors.append(f"{kind}_missing")
        elif not P(source).is_file():
            errors.append(f"{kind}_missing")
        else:
            version = host.tool_version(P(source), kind)
            if kind == "bun" and version != BUN_VERSION:
                errors.append("bun_version")
            elif recorded.get(kind) and version != recorded[kind]:
                # The runtime refuses a dependency whose version differs from runtime.json.
                errors.append(f"{kind}_version_mismatch")
    if not exists(BASE / "data.img"):
        if inputs.data_size is None:
            errors.append("data_size_required")
        elif not DATA_SIZE.match(inputs.data_size):
            errors.append("data_size_invalid")
    if env.release is None:
        errors.append("release_required")
    elif not env.release_installed and not exists(env.release):
        archive = inputs.archive
        try:
            env.archive_data = host.load_archive(archive.path, archive.sha256)
        except ir.InstallError as error:
            errors.append(error.args[0])
        else:
            cloud = env.archive_data[2]
            if any(cloud[name] != env.ctx.cloud[name] for name in ir.CLOUD_FILES):
                errors.append("archive_cloud_mismatch")
    if not host.sshd_present():
        errors.append("sshd_missing")
    if not env.p("/etc/logrotate.d").is_dir():
        errors.append("logrotate_missing")
    if errors:
        raise BootstrapError(",".join(errors), errors=errors)


def plan(ctx: Context, inputs: Inputs) -> dict:
    env = Env(ctx, inputs, "plan")
    preflight(env)
    _run(env)
    return {"status": "plan", "release": env.release, "actions": env.actions}


def apply(ctx: Context, inputs: Inputs) -> dict:
    env = Env(ctx, inputs, "apply")
    preflight(env)
    _run(env)
    result = {"status": "applied" if env.actions else "unchanged", "release": env.release, "actions": env.actions}
    if env.restart_required:
        result.update(status="restart_required", restart_required=env.restart_required)
    return result


# ---------------------------------------------------------------- restore


SIDECARS = ("brain.sqlite-wal", "brain.sqlite-shm", "brain.sqlite-journal")
SWAPPED = ("brain.sqlite", "sources", "artifacts", "config/local-console.json")


def swap_in(state: P, restored: P, aside: P, moved: dict | None = None) -> dict:
    """Move the current data aside (same filesystem) and the restored data in. An item the backup
    does not carry stays in place; the old SQLite sidecars always leave with the old database.
    `moved` is updated after every rename, so a failure part way through can be undone exactly."""
    moved = {"old": [], "new": []} if moved is None else moved
    if _lstat(aside / "config") is None:
        prepare_aside(aside)
    if _lstat(restored / "brain.sqlite") is None:
        fail("restore_database_missing")
    for name in (*SWAPPED, *SIDECARS):
        incoming = _lstat(restored / name) is not None
        if (incoming or name in SIDECARS) and _lstat(state / name) is not None:
            os.rename(state / name, aside / name)
            moved["old"].append(name)
    for name in (*SWAPPED, *SIDECARS):
        if _lstat(restored / name) is not None:
            os.rename(restored / name, state / name)
            moved["new"].append(name)
    return moved


def prepare_aside(aside: P) -> None:
    """Every directory a swap or its rollback writes into, created before Brain is stopped."""
    for path in (aside, aside / "config", aside / "failed-restore", aside / "failed-restore/config"):
        if _lstat(path) is None:
            path.mkdir(mode=0o700)


def swap_back(state: P, aside: P, moved: dict, failed: P) -> None:
    for path in (failed, failed / "config"):
        if _lstat(path) is None:
            path.mkdir(mode=0o700)
    # Sidecars in state/ belong to the new database only once it is in place; before that they are
    # old sidecars that never moved and must stay with the old database.
    current = SIDECARS if "brain.sqlite" in moved["new"] else ()
    for name in dict.fromkeys((*moved["new"], *current)):
        if _lstat(state / name) is not None:
            os.rename(state / name, failed / name)
    for name in moved["old"]:
        os.rename(aside / name, state / name)


def swap_with_rollback(state: P, restored: P, aside: P, after, stop, start) -> dict:
    """swap_in, then `after()` (start and verify). Any failure in either, including one part way
    through the swap, stops Brain, puts the previous data back and starts it again."""
    if _lstat(aside / "failed-restore/config") is None:
        prepare_aside(aside)
    moved: dict = {"old": [], "new": []}
    try:
        swap_in(state, restored, aside, moved)
        after()
        return {"status": "swapped"}
    except BaseException as failure:
        stop()
        swap_back(state, aside, moved, aside / "failed-restore")
        start()
        code = failure.args[0] if isinstance(failure, (BootstrapError, ir.InstallError)) and failure.args else type(failure).__name__
        return {"status": "rolled_back", "trigger": code}


def _chown_tree(root: P, uid: int, gid: int) -> None:
    for dirpath, dirnames, filenames in os.walk(root):
        os.chown(dirpath, uid, gid)
        for name in (*dirnames, *filenames):
            os.chown(os.path.join(dirpath, name), uid, gid, follow_symlinks=False)


def _table_counts_match(db: P, manifest: dict) -> bool:
    counts = bp.table_counts(db)
    return all(counts.get(t) == n for t, n in manifest["watermarks"]["counts"].items())


def restore_state(cipher_path: P, sidecar_path: P, key_dir: P, host) -> dict:
    """Restore a resealed backup into state/ with Brain stopped; roll back on any failure."""
    try:
        meta = json.loads(sidecar_path.read_text())
        bp.validate_sidecar(meta)
    except (OSError, ValueError, bp.PullError):
        fail("sidecar_invalid")
    account = pwd.getpwnam(BRAIN_USER)
    uid, gid = account.pw_uid, account.pw_gid
    release = P(ir.release_dir_from_dropin((UNIT_DIR / "osborn-brain.service.d/30-deepseek.conf").read_text()))
    cipher = cipher_path.read_bytes()
    stamp = f"{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{uuid.uuid4().hex[:6]}"
    work = DATA / f"restore-{stamp}"
    work.mkdir(mode=0o700)
    keep_work = False
    try:
        (work / "extract").mkdir(mode=0o700)
        try:
            extracted = bp.unpack(cipher, meta, key_dir / "key.pem", key_dir / "cert.pem", work / "extract")
        except bp.PullError as error:
            fail(error.args[0])
        _chown_tree(work, uid, gid)
        restored = work / "restored"
        code = (f'import {{restoreBackup}} from "{release}/src/local-console/backup.ts";'
                f'console.log(JSON.stringify(restoreBackup({json.dumps(str(extracted / "manifest.json"))},'
                f'{json.dumps(str(restored))}).manifest))')
        manifest = json.loads(ir.bun("-e", code, scratch=work).splitlines()[-1])
        db = restored / "brain.sqlite"
        with closing(sqlite3.connect(f"file:{db}?mode=ro", uri=True)) as conn:
            if conn.execute("pragma integrity_check").fetchone()[0] != "ok":
                fail("restore_integrity")
        if manifest.get("backup_id") != meta["backup_id"] or not _table_counts_match(db, manifest):
            fail("restore_counts_mismatch")
        fingerprint = bp.logical_fingerprint(db)
        ir.verify_compatibility(db, [release], work, uid, gid)
        pause_forced = False
        if not ir.paused(db):
            code = (f'import {{LocalConsoleStore}} from "{release}/src/local-console/store.ts";'
                    f'const s=new LocalConsoleStore({{path:{json.dumps(str(db))},snapshots:{json.dumps(str(work / "snapshots"))}}});'
                    's.setPaused(true);s.close();console.log("paused")')
            ir.bun("-e", code, scratch=work)
            pause_forced = True
            if not ir.paused(db):
                fail("restore_pause_failed")
        ir.normalize_sidecars(restored, uid, gid)
        aside = DATA / f"pre-restore-{stamp}"
        prepare_aside(aside)  # before Brain stops: a full volume fails here with Brain still running
        ir.run("systemctl", "stop", BRAIN_UNIT)
        if ir.prop(BRAIN_UNIT, "MainPID") != "0":
            fail("stop_not_verified")

        def after():
            ir.normalize_sidecars(STATE, uid, gid)
            ir.run("systemctl", "start", BRAIN_UNIT)
            if not host.wait_healthy():
                fail("brain_not_healthy")
            if not ir.paused(STATE / "brain.sqlite"):
                fail("pause_not_preserved")

        def start():
            ir.normalize_sidecars(STATE, uid, gid)
            ir.run("systemctl", "start", BRAIN_UNIT)

        try:
            installed = json.loads(ir.CONFIG.read_text())
        except (OSError, ValueError):
            installed = None
        sealed = restore_needs_watermark(manifest, installed)
        keep_work = True  # if the rollback itself fails, keep every copy for the operator
        # A restore opens a restore session (spec 7.4): the next start must prove the deletion-ledger
        # watermark before it serves; ordinary restarts never need it. Written before Brain starts.
        write_restore_session(meta["backup_id"])
        # A sealed restore is NOT started here: Brain would refuse (watermark proof missing) and the
        # health check would roll the restore back. The operator verifies the ledger watermark
        # (brain-watermark verify), re-imports escrowed keys and then starts the service.
        outcome = swap_with_rollback(STATE, restored, aside, (lambda: None) if sealed else after,
                                     lambda: ir.run("systemctl", "stop", BRAIN_UNIT), (lambda: None) if sealed else start)
        keep_work = False
        if outcome["status"] != "swapped":
            RESTORE_SESSION.unlink(missing_ok=True)  # nothing was restored
            return {**outcome, "pre_restore": str(aside)}
        if sealed:
            return {"status": "restored_stopped_pending_watermark", "backup_id": meta["backup_id"],
                    "restored_fingerprint": fingerprint, "pause_forced": pause_forced,
                    "tables": len(manifest["watermarks"]["counts"]), "pre_restore": str(aside), "release": str(release),
                    "next": ["brain-watermark verify", "brain-keys import (escrowed keys)", "systemctl start osborn-brain"]}
        return {"status": "restored_paused", "backup_id": meta["backup_id"], "restored_fingerprint": fingerprint,
                "pause_forced": pause_forced, "tables": len(manifest["watermarks"]["counts"]),
                "pre_restore": str(aside), "release": str(release)}
    finally:
        if not keep_work:
            shutil.rmtree(work, ignore_errors=True)


def restore_needs_watermark(manifest: dict, config: dict | None) -> bool:
    """A cipher backup, or a runtime with sealing, must prove the ledger watermark before it serves."""
    sealing = isinstance(config, dict) and isinstance(config.get("cloud_machine"), dict) \
        and "sealing" in config["cloud_machine"]
    return manifest.get("cipher") is True or sealing


def write_restore_session(backup_id: str, path: P | None = None) -> None:
    """`/etc/osborn-brain/restore-session.json {restored_at, backup_id}`; its presence gates the watermark check."""
    path = path or RESTORE_SESSION
    account = pwd.getpwnam(BRAIN_USER)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chown(path.parent, account.pw_uid, account.pw_gid)
    ir.replace_atomic(path, json.dumps({"restored_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                        "backup_id": backup_id}).encode(), 0o600, (account.pw_uid, account.pw_gid))


# ---------------------------------------------------------------- the real host


def _cmd(*args: str, timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(args, text=True, capture_output=True, timeout=timeout)


class SystemHost:
    """Host effects (only `apply`/`restore` call the mutating ones)."""

    def user(self, name: str):
        try:
            entry = pwd.getpwnam(name)
        except KeyError:
            return None
        password = None
        try:
            for line in P("/etc/shadow").read_text().splitlines():
                fields = line.split(":")
                if fields[0] == name:
                    password = fields[1]
        except OSError:
            pass
        return {"uid": entry.pw_uid, "gid": entry.pw_gid, "shell": entry.pw_shell, "password": password}

    def list_users(self) -> list[str]:
        return sorted(p.pw_name for p in pwd.getpwall() if not is_dynamic_uid(p.pw_uid))

    def is_system_uid(self, uid: int) -> bool:
        return 0 < uid < 1000

    def add_user(self, name: str) -> None:
        ir.run("useradd", "--system", "--no-create-home", "--shell", NOLOGIN, name)

    def set_password_star(self, name: str) -> None:
        ir.run("usermod", "-p", "*", name)

    def set_shell(self, name: str, shell: str) -> None:
        ir.run("usermod", "-s", shell, name)

    def unit_state(self, unit: str) -> tuple[str, str]:
        return (_cmd("systemctl", "is-enabled", unit).stdout.strip() or "unknown",
                _cmd("systemctl", "is-active", unit).stdout.strip() or "unknown")

    def need_reload(self, unit: str) -> bool:
        return _cmd("systemctl", "show", unit, "--value", "-p", "NeedDaemonReload").stdout.strip() == "yes"

    def daemon_reload(self) -> None:
        ir.run("systemctl", "daemon-reload")

    def enable(self, unit: str) -> None:
        ir.run("systemctl", "enable", unit)

    def start(self, unit: str) -> None:
        ir.run("systemctl", "start", unit)

    def mount_info(self, where: str):
        found = _cmd("findmnt", "-n", "-o", "SOURCE,FSTYPE", "--mountpoint", where)
        if found.returncode != 0 or not found.stdout.split():
            return None
        source, fstype = (found.stdout.split() + [""])[:2]
        backfile = _cmd("losetup", "-n", "-O", "BACK-FILE", source).stdout.strip() if source.startswith("/dev/loop") else ""
        return {"source": source, "fstype": fstype, "backfile": backfile}

    def make_image(self, path: P, size: str) -> None:
        """Format a private temporary file and publish it only once complete; never replace an image."""
        temp = path.with_name(f".{path.name}.partial-{uuid.uuid4().hex}")
        os.close(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
        try:
            ir.run("truncate", "-s", size, str(temp))
            ir.run("mkfs.ext4", "-q", "-F", str(temp), timeout=600)
            os.link(temp, path)  # fails if data.img appeared meanwhile
        finally:
            temp.unlink(missing_ok=True)

    def sshd_present(self) -> bool:
        return P("/usr/sbin/sshd").is_file()

    def sshd_test(self):
        P("/run/sshd").mkdir(mode=0o755, exist_ok=True)  # the privilege-separation runtime dir
        result = _cmd("/usr/sbin/sshd", "-t")
        return None if result.returncode == 0 else result.stderr.strip()[-400:]

    def sshd_effective(self, user: str):
        result = _cmd("/usr/sbin/sshd", "-T", "-C", f"user={user},host=localhost,addr=127.0.0.1")
        return set(result.stdout.splitlines()) if result.returncode == 0 else None

    def reload_ssh(self) -> None:
        ir.run("systemctl", "try-reload-or-restart", "ssh.service")

    def cert_ok(self, pem: bytes) -> bool:
        return subprocess.run(["openssl", "x509", "-noout"], input=pem, capture_output=True, timeout=30).returncode == 0

    def tool_version(self, path: P, kind: str) -> str:
        result = _cmd(str(path), "--version", timeout=60)
        words = result.stdout.split()
        return words[0] if result.returncode == 0 and words else ""

    def python(self) -> tuple[str, str]:
        # The runtime rejects symlinked dependency paths; Ubuntu's /usr/bin/python3 is one.
        path = os.path.realpath("/usr/bin/python3")
        return path, ir.run(path, "--version").split()[1]

    def load_archive(self, archive: P, sha256: str):
        return ir.load_archive(archive, sha256)

    def stage_release(self, data, members, target: P, uid: int, gid: int) -> None:
        ir.stage_release(data, members, target, uid, gid)

    def verify_release(self, release: P, release_id: str, uid: int, gid: int) -> None:
        with ir.scratch(DATA, uid, gid) as work:
            ir.verify_release(release, release_id, work)

    def restart_pending(self, unit: str, paths: list[P]) -> bool:
        """True when an active unit's file or drop-in is newer than the unit's activation."""
        if _cmd("systemctl", "is-active", unit).stdout.strip() != "active":
            return False
        value = _cmd("systemctl", "show", unit, "--value", "-p", "ActiveEnterTimestampMonotonic").stdout.strip()
        if not value.isdigit() or value == "0":
            return False
        since = time.time() - (time.monotonic() - int(value) / 1e6)  # systemd and Python share CLOCK_MONOTONIC
        return any(path.is_file() and path.stat().st_mtime > since for path in paths)

    def wait_healthy(self, seconds: int = 90) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            pid = _cmd("systemctl", "show", BRAIN_UNIT, "--value", "-p", "MainPID").stdout.strip()
            if _cmd("systemctl", "is-active", BRAIN_UNIT).stdout.strip() == "active" and pid not in ("", "0"):
                try:
                    if ir.healthy(pid):
                        return True
                except ir.InstallError:
                    pass
            time.sleep(2)
        return False


# ---------------------------------------------------------------- command line


def normalize_argv(argv: list[str]) -> list[str]:
    """`--check` and `--dry-run` are spelled as modes; `apply --dry-run` is the dry run too."""
    if argv[:1] == ["--check"]:
        return ["check", *argv[1:]]
    if argv[:1] == ["--dry-run"]:
        return ["plan", *argv[1:]]
    if argv[:1] == ["apply"] and "--dry-run" in argv:
        return ["plan", *(a for a in argv[1:] if a != "--dry-run")]
    return list(argv)


def _inputs(a) -> Inputs:
    archive_args = (a.archive, a.sha256, a.release_id, a.label)
    if any(archive_args) and not all(archive_args):
        fail("archive_args_incomplete")
    bundle = None
    if a.secrets or a.key_dir:
        if not (a.secrets and a.key_dir):
            fail("secrets_args_incomplete")
        bundle = parse_bundle(open_sealed(P(a.secrets).read_bytes(), P(a.key_dir)))
    return Inputs(
        bundle=bundle,
        archive=Archive(P(a.archive), a.sha256, a.release_id, a.label) if a.archive else None,
        bun=P(a.bun) if a.bun else None,
        claude=P(a.claude) if a.claude else None,
        data_size=a.data_size,
        with_backup_timer=a.with_backup_timer,
    )


def _write_out(path: str, body: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(body)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="bootstrap_host.py")
    sub = parser.add_subparsers(dest="mode", required=True)
    check_p = sub.add_parser("check")
    check_p.add_argument("--with-backup-timer", action="store_true")
    for name in ("plan", "apply"):
        p = sub.add_parser(name)
        p.add_argument("--secrets")
        p.add_argument("--key-dir")
        p.add_argument("--archive")
        p.add_argument("--sha256")
        p.add_argument("--release-id")
        p.add_argument("--label")
        p.add_argument("--bun")
        p.add_argument("--claude")
        p.add_argument("--data-size")
        p.add_argument("--with-backup-timer", action="store_true")
    p = sub.add_parser("keygen")
    p.add_argument("--out", required=True)
    p = sub.add_parser("seal")
    p.add_argument("--cert", required=True)
    p.add_argument("--in", dest="source", required=True)
    p.add_argument("--out", required=True)
    p = sub.add_parser("reseal-backup")
    p.add_argument("--export", required=True)
    p.add_argument("--key", required=True)
    p.add_argument("--cert", required=True)
    p.add_argument("--host-cert", required=True)
    p.add_argument("--out", required=True)
    p = sub.add_parser("restore")
    p.add_argument("--bundle", required=True)
    p.add_argument("--sidecar", required=True)
    p.add_argument("--key-dir", required=True)
    a = parser.parse_args(normalize_argv(argv))

    if a.mode == "keygen":
        print(json.dumps(keygen(P(a.out))))
        return 0
    if a.mode == "seal":
        source = P(a.source).read_bytes()
        parse_bundle(source)  # never seal a bundle the host would refuse
        _write_out(a.out, seal(P(a.cert), source))
        print(json.dumps({"status": "sealed", "out": a.out}))
        return 0
    if a.mode == "reseal-backup":
        _write_out(a.out, reseal_backup(P(a.export), P(a.key), P(a.cert), P(a.host_cert)))
        print(json.dumps({"status": "resealed", "out": a.out}))
        return 0

    if sys.flags.optimize:
        fail("optimize_disables_gates")
    if os.geteuid() != 0:
        fail("root_required")
    ctx = Context(layout=Layout(), host=SystemHost(), cloud=repo_cloud_files())
    if a.mode == "check":
        report = check(ctx, with_backup_timer=a.with_backup_timer)
        print(json.dumps(report))
        return 0 if report["status"] == "no_drift" else 3
    os.umask(0o077)
    if a.mode == "plan":
        print(json.dumps(plan(ctx, _inputs(a))))
        return 0
    with ir.deployment_lock(ir.LOCK):
        if a.mode == "apply":
            result = apply(ctx, _inputs(a))
            print(json.dumps(result))
            return 3 if result["status"] == "restart_required" else 0
        result = restore_state(P(a.bundle), P(a.sidecar), P(a.key_dir), ctx.host)
        print(json.dumps(result))
        return 0 if result["status"] == "restored_paused" else 1


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except BootstrapError as refusal:
        print(json.dumps({"status": "refused", "errors": refusal.errors, "detail": refusal.detail}))
        sys.exit(2)
    except ir.InstallError as refusal:
        print(json.dumps({"status": "refused", "errors": [refusal.args[0]], "detail": refusal.detail}))
        sys.exit(2)
