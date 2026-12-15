#!/usr/bin/env python3
"""Pull, verify and restore-drill the cloud Brain's encrypted exports on the owner's Mac (migration M4).

  backup_pull.py pull  --dest <dir> --key <pem> --cert <pem> [--keep 30] [--transfer-timeout 21600]
  backup_pull.py drill --export <file.cms> --key <pem> --cert <pem> --work <new dir> [--repo <brain checkout>]
  backup_pull.py sync-user-keys --dest <dir> [--keys <dir>]
  backup_pull.py destroy-user-key --op-id <uuid> --user <uuid> --key-version N --challenge <uuid> --key <pem> [--keys <dir>]
  backup_pull.py serve-escrow --key <pem> [--keys <dir>] [--dest <dir>]

`pull` resumes verified 18 000-byte chunks of the newest export through Tencent TAT,
checks the ciphertext hash from the sidecar, decrypts it with
the owner's private key, checks the plaintext hash, extracts it privately and runs Brain's own
verifyBackup. Only the ciphertext and sidecar are kept; decrypted data is removed.
`drill` restores an export into an empty directory with Brain's restoreBackup and checks SQLite
integrity, per-table counts against the manifest, the pause state, and that the current Brain
store opens the restored database without changing it; it reports the elapsed time.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import fcntl
import hashlib
import io
import json
import lzma
import os
import pathlib
import re
import shlex
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tarfile
import time
from contextlib import closing

P = pathlib.Path
REPO = P(__file__).resolve().parent.parent.parent
REMOTE = "/var/backups/osborn-brain"
CHUNK = 18_000
TRANSFER_TIMEOUT = 6 * 3600
MAX_CIPHER = 512 * 1024**2
EXPORT = re.compile(r"^brain-\d{8}T\d{6}Z-[0-9a-f]{8}\.cms$")
BACKUP_ID = re.compile(r"^backup-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
FORMAT = "tar+xz, CMS enveloped (AES-256-CBC, RSA recipient), DER"
HEX64 = re.compile(r"^[0-9a-f]{64}$")


class PullError(Exception):
    """A refusal with a stable code."""


def fail(code: str) -> None:
    raise PullError(code)


# ---------------------------------------------------------------- pure functions


def chunk_plan(size: int, chunk: int = CHUNK) -> list[tuple[int, int]]:
    return [(offset, min(chunk, size - offset)) for offset in range(0, size, chunk)]


def newest_export(names: list[str]) -> str | None:
    exports = sorted(n for n in names if EXPORT.fullmatch(n))
    return exports[-1] if exports else None


def validate_sidecar(meta: dict) -> None:
    ok = (
        isinstance(meta, dict)
        and isinstance(meta.get("backup_id"), str) and BACKUP_ID.match(meta["backup_id"])
        and meta.get("format") == FORMAT
        and type(meta.get("cipher_bytes")) is int and 0 < meta["cipher_bytes"] <= MAX_CIPHER
        and isinstance(meta.get("plaintext_bytes"), int) and meta["plaintext_bytes"] > 0
        and all(isinstance(meta.get(k), str) and HEX64.fullmatch(meta[k]) for k in ("cipher_sha256", "plaintext_sha256", "recipient_sha256"))
        and isinstance(meta.get("captured_at"), str)
    )
    if not ok:
        fail("sidecar_invalid")


def safe_extract(archive: bytes, target: P) -> P:
    """Extract a single backup-<id>/ tree with private modes; refuse anything else."""
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as tf:
        members = tf.getmembers()
        roots = {m.name.split("/")[0] for m in members}
        if len(roots) != 1 or not BACKUP_ID.match(next(iter(roots), "")):
            fail("archive_member_root")
        for m in members:
            parts = m.name.split("/")
            if m.name.startswith("/") or any(p in ("", ".", "..") for p in parts):
                fail("archive_member_path")
            if not (m.isfile() or m.isdir()):
                fail("archive_member_type")
        for m in sorted(members, key=lambda m: m.name):
            dest = target / m.name
            if m.isdir():
                dest.mkdir(mode=0o700)
            else:
                fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                with os.fdopen(fd, "wb") as out:
                    out.write(tf.extractfile(m).read())
        return target / next(iter(roots))


# ---------------------------------------------------------------- per-user key escrow (spec 7.4)

# The escrow outbox and spool live under the service-writable data tree (the sandboxed service cannot
# write /var/backups); the root-run TAT commands read and answer them.
ESCROW_ROOT = "/var/lib/osborn-brain"
KEYS_REMOTE = "escrow/user-keys"
SPOOL_REMOTE = "escrow/spool"
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
ERASED_FILE = "erased-users.json"
EXCLUDE_FROM_TIME_MACHINE = True  # tests switch it off
README = (
    "Per-user key escrow for the OSBORN Brain cloud host.\n\n"
    "Each <user>/<version>.key.cms is a user's data key encrypted for the backup certificate.\n"
    "Do NOT copy, back up or sync this folder: it is excluded from Time Machine on purpose, and the\n"
    "`destroy-user-key` operation must be able to erase every copy. erased-users.json lists the users\n"
    "whose keys were destroyed; their keys are never pulled again.\n")


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())


def canonical_json(value) -> bytes:
    """Sorted keys, no whitespace, UTF-8: the bytes src/security/tombstone-log.ts canonicalJson produces."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def keys_home(path: P) -> P:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    readme = path / "README.txt"
    if not readme.exists():
        readme.write_text(README)
    if EXCLUDE_FROM_TIME_MACHINE and not os.environ.get("BRAIN_NO_TMUTIL"):  # Time Machine must never copy the escrow (best effort; macOS only)
        try:
            subprocess.run(["tmutil", "addexclusion", str(path)], capture_output=True, timeout=30)
        except (OSError, subprocess.TimeoutExpired):
            pass
    return path


def erased_users(keys: P) -> dict:
    try:
        return json.loads((keys / ERASED_FILE).read_text())
    except (OSError, ValueError):
        return {}


def sign_destroy(key: P, body: dict) -> str:
    """RSA PKCS#1 v1.5 + SHA-256 over the canonical five fields, as the host verifies it."""
    message = canonical_json({k: body[k] for k in ("op_id", "user", "key_version", "challenge", "destroyed_at")})
    result = subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(key)], input=message, capture_output=True, timeout=60)
    if result.returncode != 0:
        fail("sign_failed")
    return base64.b64encode(result.stdout).decode()


@contextlib.contextmanager
def escrow_lock(keys: P):
    """One Mac-side lock across key synchronization and destruction: a pull can never write a key
    back after a destroy receipt was signed (the erased-user check and the final write are atomic)."""
    keys_home(keys)
    fd = os.open(keys / ".escrow.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def destroy_user_key(keys: P, signing_key: P, op_id: str, user: str, key_version: int, challenge: str,
                     now=lambda: time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())) -> dict:
    with escrow_lock(keys):
        return _destroy_user_key(keys, signing_key, op_id, user, key_version, challenge, now)


def _destroy_user_key(keys: P, signing_key: P, op_id: str, user: str, key_version: int, challenge: str, now) -> dict:
    """Delete every escrow copy of the user's key and sign the receipt. Idempotent: a repeated request
    returns the original receipt (same destroyed_at), so a lost reply can simply be asked again."""
    if not (UUID_RE.match(op_id) and UUID_RE.match(user) and UUID_RE.match(challenge)
            and isinstance(key_version, int) and key_version >= 1):
        fail("destroy_request_invalid")
    keys_home(keys)
    erased = erased_users(keys)
    prior = erased.get(user)
    if prior and prior.get("op_id") != op_id:
        fail("destroy_op_mismatch")
    destroyed_at = prior["destroyed_at"] if prior else now()
    folder = keys / user
    if folder.is_dir() and not folder.is_symlink():
        for copy in folder.iterdir():
            if copy.is_file() and not copy.is_symlink():
                size = copy.stat().st_size
                with open(copy, "r+b") as f:  # overwrite before unlink
                    f.write(b"\0" * size)
                    f.flush()
                    os.fsync(f.fileno())
            copy.unlink()
        folder.rmdir()
        fsync_dir(keys)
    erased[user] = {"op_id": op_id, "destroyed_at": destroyed_at}
    write_private(keys / ERASED_FILE, json.dumps(erased, sort_keys=True).encode())  # durable before the receipt is signed
    body = {"op_id": op_id, "user": user, "key_version": key_version, "challenge": challenge, "destroyed_at": destroyed_at}
    return {**body, "signature": sign_destroy(signing_key, body)}


def sync_user_keys(fetcher, keys: P) -> dict:
    """Pull the host's escrow blobs for users that were not erased; an erased user is never pulled again."""
    with escrow_lock(keys):
        return _sync_user_keys(fetcher, keys)


def _sync_user_keys(fetcher, keys: P) -> dict:
    erased = erased_users(keys)
    pulled, skipped = [], []
    for user in sorted(n for n in fetcher.listdir(KEYS_REMOTE) if UUID_RE.match(n)):
        if user in erased:
            skipped.append(user)
            continue
        for name in sorted(fetcher.listdir(f"{KEYS_REMOTE}/{user}")):
            if not re.fullmatch(r"\d+\.key\.cms", name):
                continue
            target = keys / user / name
            if target.exists():
                continue
            (keys / user).mkdir(mode=0o700, exist_ok=True)
            write_private(target, fetcher.read_bytes(f"{KEYS_REMOTE}/{user}/{name}"))
            pulled.append(f"{user}/{name}")
    return {"status": "keys_synced", "pulled": pulled, "skipped_erased": skipped}


def serve_escrow(fetcher, keys: P, signing_key: P, dest: P | None = None) -> dict:
    """Answer the host's destroy requests: destroy, sign, write the receipt back; keep the Mac's copy
    of every erase_op and of the tombstone log."""
    with escrow_lock(keys):
        return _serve_escrow(fetcher, keys, signing_key, dest)


def _serve_escrow(fetcher, keys: P, signing_key: P, dest: P | None) -> dict:
    if dest is None:
        fail("escrow_dest_required")  # the erase intent must have a durable Mac copy before anything is destroyed
    home = keys_home(dest)
    (home / "erase-ops").mkdir(mode=0o700, exist_ok=True)
    fsync_dir(home)
    acked = set(fetcher.listdir(f"{SPOOL_REMOTE}/acks"))
    # 1. Every operation record is stored durably and ACKNOWLEDGED (by hash) before any key is touched:
    #    the host proceeds to destroy only after it sees the ack for its final record.
    for name in sorted(fetcher.listdir(f"{SPOOL_REMOTE}/ops")):
        if not re.fullmatch(r"[0-9a-f-]{36}\.json", name):
            continue
        body = fetcher.read_bytes(f"{SPOOL_REMOTE}/ops/{name}")
        write_private(home / "erase-ops" / name, body)
        digest = hashlib.sha256(body).hexdigest()
        current = None
        if name in acked:
            try:
                current = json.loads(fetcher.read_bytes(f"{SPOOL_REMOTE}/acks/{name}")).get("sha256")
            except ValueError:
                current = None
        if current != digest:
            fetcher.write_text(f"{SPOOL_REMOTE}/acks/{name}", json.dumps({"sha256": digest}))
    served = []
    for name in sorted(fetcher.listdir(f"{SPOOL_REMOTE}/requests")):
        if not re.fullmatch(r"[0-9a-f-]{36}\.json", name):
            continue
        receipt_name = f"{SPOOL_REMOTE}/receipts/{name}"
        if name in fetcher.listdir(f"{SPOOL_REMOTE}/receipts"):
            continue
        request = json.loads(fetcher.read_bytes(f"{SPOOL_REMOTE}/requests/{name}"))
        if not (home / "erase-ops" / name).is_file():
            fail("escrow_op_missing")
        receipt = _destroy_user_key(keys, signing_key, request["op_id"], request["user"], request["key_version"], request["challenge"], _now)
        fetcher.write_text(receipt_name, json.dumps(receipt, sort_keys=True))
        served.append(request["op_id"])
    if "tombstones.log" in fetcher.listdir(SPOOL_REMOTE):
        write_private(home / "tombstones.log", fetcher.read_bytes(f"{SPOOL_REMOTE}/tombstones.log"))
    return {"status": "escrow_served", "served": served}


# ---------------------------------------------------------------- fetchers


class LocalFetcher:
    """Reads exports from a local directory (tests and CI)."""

    def __init__(self, root: P) -> None:
        self.root = root

    def list(self) -> list[str]:
        return sorted(p.name for p in self.root.iterdir())

    def read_text(self, name: str) -> str:
        return (self.root / name).read_text()

    def read_chunk(self, name: str, offset: int, length: int) -> bytes:
        with open(self.root / name, "rb") as f:
            f.seek(offset)
            return f.read(length)

    def listdir(self, rel: str) -> list[str]:
        path = self.root / rel
        return sorted(p.name for p in path.iterdir()) if path.is_dir() else []

    def read_bytes(self, rel: str) -> bytes:
        return (self.root / rel).read_bytes()

    def write_text(self, rel: str, text: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


# TAT task states that are not final yet (DELIVER_DELAYED is a documented, recoverable delivery delay).
TAT_PENDING = frozenset({"PENDING", "DELIVERING", "DELIVER_DELAYED", "RUNNING", "START_FAILED_RETRY"})


def progress(status: str, **counts) -> None:
    print(json.dumps({"status": status, **counts}), file=sys.stderr, flush=True)


# Read exactly once on the host. Keep the header plus Base64 below TAT's 24 KiB output limit.
READ_RANGE = """import base64, hashlib, sys
path, offset, length = sys.argv[1:]
with open(path, 'rb') as stream:
    stream.seek(int(offset))
    data = stream.read(int(length))
print(offset, hashlib.sha256(data).hexdigest(), base64.b64encode(data).decode(), end='')
"""


def decode_range(output: str, offset: int, length: int) -> bytes:
    position, digest, encoded = output.split(" ")
    data = base64.b64decode(encoded, validate=True)
    if position != str(offset) or len(data) != length or hashlib.sha256(data).hexdigest() != digest:
        fail("tat_chunk_invalid")
    return data


class TatFetcher:
    """Reads exports from the Daoplatform host through Tencent TAT (read-only commands)."""

    def __init__(self, instance: str = "lhins-cafjip8t", region: str = "ap-singapore", tccli=None, sleep=time.sleep,
                 transfer_timeout: int | None = None) -> None:
        self.instance, self.region = instance, region
        self._call, self._sleep = tccli, sleep
        self.deadline = None if transfer_timeout is None else time.monotonic() + transfer_timeout

    def _remaining(self) -> float:
        if self.deadline is None:
            return float("inf")
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            fail("transfer_timeout")
        return remaining

    def _tccli(self, *args: str) -> dict:
        timeout = min(120, self._remaining())
        if self._call is not None:
            return self._call(*args)
        out = subprocess.run(["tccli", *args, "--region", self.region], check=True, capture_output=True, text=True, timeout=timeout)
        return json.loads(out.stdout)

    def _run(self, script: str) -> str:
        content = base64.b64encode(script.encode()).decode()
        invocation = self._tccli("tat", "RunCommand", "--InstanceIds", json.dumps([self.instance]), "--Content", content,
                                 "--CommandType", "SHELL", "--Timeout", "120", "--SaveCommand", "false")["InvocationId"]
        for _ in range(120):
            self._sleep(min(2, self._remaining()))
            tasks = self._tccli("tat", "DescribeInvocationTasks", "--Filters",
                                json.dumps([{"Name": "invocation-id", "Values": [invocation]}]), "--HideOutput", "false")["InvocationTaskSet"]
            if tasks and tasks[0]["TaskStatus"] not in TAT_PENDING:
                result = tasks[0].get("TaskResult", {})
                if tasks[0]["TaskStatus"] != "SUCCESS" or result.get("ExitCode") != 0:
                    fail("tat_command_failed")
                if result.get("Dropped"):
                    fail("tat_truncated")
                return base64.b64decode(result.get("Output", "") or b"", validate=True).decode()
        fail("tat_timeout")
        raise AssertionError  # unreachable

    def _read(self, script, decode, offset=None):
        # Only export reads are idempotent. Never replay escrow operations or log tccli arguments/output.
        for attempt in range(1, 4):
            try:
                value = decode(self._run(script))
                self._remaining()
                return value
            except PullError as error:
                reason = error.args[0]
                if reason == "transfer_timeout":
                    raise
            except (subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
                reason = "tat_read_failed"
            self._remaining()
            progress("pull_read_failed", offset=offset, attempt=attempt, error=reason)
            if attempt == 3:
                fail(reason)
            self._sleep(min(2 ** attempt, self._remaining()))

    def list(self) -> list[str]:
        return self._read(f"ls -1 {REMOTE}", str.split)

    def read_text(self, name: str) -> str:
        if not re.fullmatch(r"brain-\d{8}T\d{6}Z-[0-9a-f]{8}\.json", name):
            fail("remote_name_invalid")
        return self._read(f"cat {REMOTE}/{name}", str)

    def read_chunk(self, name: str, offset: int, length: int) -> bytes:
        if (not EXPORT.fullmatch(name) or type(offset) is not int or type(length) is not int
                or offset < 0 or not 0 < length <= CHUNK or offset + length > MAX_CIPHER):
            fail("remote_name_invalid")
        script = shlex.join(["python3", "-I", "-B", "-c", READ_RANGE, f"{REMOTE}/{name}", str(offset), str(length)])
        return self._read(script, lambda output: decode_range(output, offset, length), offset)

    @staticmethod
    def _rel(rel: str) -> str:
        if not re.fullmatch(r"[A-Za-z0-9._/-]{1,200}", rel) or ".." in rel.split("/"):
            fail("remote_name_invalid")
        return f"{ESCROW_ROOT}/{rel}" if rel.startswith("escrow/") else f"{REMOTE}/{rel}"

    def listdir(self, rel: str) -> list[str]:
        return self._run(f"ls -1 {self._rel(rel)} 2>/dev/null || true").split()

    def read_bytes(self, rel: str) -> bytes:
        # Chunked through EOF like the export fetcher: a cumulative log must never be cut short.
        target, parts, offset = self._rel(rel), [], 0
        while True:
            chunk = base64.b64decode(self._run(f"tail -c +{offset + 1} {target} | head -c {CHUNK} | base64 -w0") or b"")
            parts.append(chunk)
            offset += len(chunk)
            if len(chunk) < CHUNK:
                return b"".join(parts)

    def write_text(self, rel: str, text: str) -> None:
        payload = base64.b64encode(text.encode()).decode()
        target = self._rel(rel)
        self._run(f"mkdir -p $(dirname {target}) && echo {payload} | base64 -d > {target}.tmp && mv {target}.tmp {target}")


# ---------------------------------------------------------------- operations


def decrypt(cipher: bytes, key: P, cert: P) -> bytes:
    result = subprocess.run(["openssl", "cms", "-decrypt", "-binary", "-inform", "DER", "-inkey", str(key), "-recip", str(cert)],
                            input=cipher, capture_output=True, timeout=300)
    if result.returncode != 0:
        fail("decrypt_failed")
    return result.stdout


def bun_verify(manifest: P, repo: P = REPO, verifier: P | None = None) -> dict:
    """Brain's verifyBackup, from the repository or from the bundled verifier installed outside it."""
    if verifier is not None:
        command = ["bun", "--no-env-file", str(verifier), "verify", str(manifest)]
    else:
        code = f'import {{verifyBackup}} from "{repo}/src/local-console/backup.ts";console.log(JSON.stringify(verifyBackup({json.dumps(str(manifest))})))'
        command = ["bun", "--no-env-file", "-e", code]
    result = subprocess.run(command, capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        fail("verify_backup_failed")
    return json.loads(result.stdout.strip().splitlines()[-1])


def fsync_dir(path: P) -> None:
    """Make directory entries (a rename, an unlink, a new file) durable, not just the file contents."""
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_private(path: P, body: bytes) -> None:
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(body)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)
    fsync_dir(path.parent)


@contextlib.contextmanager
def pull_lock(dest: P):
    fd = os.open(dest / ".pull.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail("pull_already_running")
        yield
    finally:
        os.close(fd)


def reclaim_pull_work(dest: P) -> list[str]:
    """Remove decrypted work a terminated pull left behind (called under the pull lock)."""
    removed = []
    for p in dest.iterdir():
        if re.match(r"^work-\d+$", p.name) and p.is_dir() and not p.is_symlink():
            shutil.rmtree(p)
            removed.append(p.name)
    return removed


def unpack(cipher: bytes, meta: dict, key: P, cert: P, work: P) -> P:
    plaintext = decrypt(cipher, key, cert)
    if hashlib.sha256(plaintext).hexdigest() != meta["plaintext_sha256"]:
        fail("plaintext_sha256")
    extracted = safe_extract(lzma.decompress(plaintext), work)
    if extracted.name != meta["backup_id"]:
        fail("backup_id_mismatch")
    return extracted


def pull(fetcher, dest: P, key: P, cert: P, keep: int = 30, verify=bun_verify) -> dict:
    if keep < 1:
        fail("invalid_keep")
    # Brain's verifyBackup/restoreBackup require absolute paths; normalize before any download.
    dest, key, cert = dest.absolute(), key.absolute(), cert.absolute()
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    with pull_lock(dest):
        reclaim_pull_work(dest)
        return _pull_locked(fetcher, dest, key, cert, keep, verify)


def download_cipher(fetcher, name: str, meta: dict, partial: P) -> bytes:
    """Under the pull lock, cache only ciphertext. Recheck each record before reuse."""
    size, expected = meta["cipher_bytes"], meta["cipher_sha256"]
    header = f"v1 {name} {expected} {size} {CHUNK}\n".encode()
    started, reused = time.monotonic(), 0
    cipher = io.BytesIO()
    fd = os.open(partial, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+b") as cache:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
            fail("unsafe_partial")
        if cache.read(len(header)) != header:
            cache.seek(0)
            cache.truncate()
            cache.write(header)
        progress("pull_started", cipher_bytes=size)
        for index, (offset, length) in enumerate(chunk_plan(size), 1):
            # Fixed-size slots (except the last). A torn write invalidates just that slot.
            position = cache.tell()
            digest, data = cache.read(32), cache.read(length)
            prefix = offset.to_bytes(8, "big")
            if len(data) == length and hashlib.sha256(prefix + data).digest() == digest:
                reused += length
            else:
                data = fetcher.read_chunk(name, offset, length)
                if len(data) != length:
                    fail("chunk_length")
                cache.seek(position)
                cache.write(hashlib.sha256(prefix + data).digest() + data)
                cache.flush()
                os.fsync(cache.fileno())
            cipher.write(data)
            if index == 1 or index % 50 == 0 or cipher.tell() == size:
                progress("pull_progress", verified_bytes=cipher.tell(), reused_bytes=reused,
                         cipher_bytes=size, seconds=round(time.monotonic() - started, 1))
    result = cipher.getvalue()
    if len(result) != size or hashlib.sha256(result).hexdigest() != expected:
        partial.unlink()
        fail("cipher_sha256")
    return result


def _pull_locked(fetcher, dest: P, key: P, cert: P, keep: int, verify) -> dict:
    remote = fetcher.list()
    name = newest_export(remote)
    if name is None:
        fail("no_remote_export")
    sidecar_name = name[:-4] + ".json"
    if sidecar_name not in remote:
        fail("sidecar_missing")
    try:
        meta = json.loads(fetcher.read_text(sidecar_name))
    except ValueError:
        fail("sidecar_invalid")
    validate_sidecar(meta)
    local = dest / name
    partial = dest / ".pull.partial"
    if (local.exists() and local.stat().st_size == meta["cipher_bytes"]
            and hashlib.sha256(local.read_bytes()).hexdigest() == meta["cipher_sha256"]):
        partial.unlink(missing_ok=True)
        # A run interrupted between the two writes leaves the ciphertext without its sidecar; repair it.
        sidecar = dest / sidecar_name
        try:
            current = json.loads(sidecar.read_text())
        except (OSError, ValueError):
            current = None
        if current != meta:
            write_private(sidecar, json.dumps(meta, sort_keys=True).encode())
        return {"status": "up_to_date", "export": name, "backup_id": meta["backup_id"]}
    started = time.monotonic()
    cipher = download_cipher(fetcher, name, meta, partial)
    work = dest / f"work-{os.getpid()}"
    work.mkdir(mode=0o700)
    try:
        extracted = unpack(cipher, meta, key, cert, work)
        manifest = verify(extracted / "manifest.json")
        if manifest.get("backup_id") != meta["backup_id"] or manifest.get("completeness", {}).get("complete") is not True:
            fail("verify_backup_mismatch")
    finally:
        shutil.rmtree(work, ignore_errors=True)
    write_private(local, cipher)
    write_private(dest / sidecar_name, json.dumps(meta, sort_keys=True).encode())
    partial.unlink()
    exports = sorted(p.name for p in dest.iterdir() if EXPORT.match(p.name))
    for old in exports[: max(0, len(exports) - keep)]:
        (dest / old).unlink()
        (dest / (old[:-4] + ".json")).unlink(missing_ok=True)
    receipt = {"status": "pulled_verified", "export": name, "backup_id": meta["backup_id"], "captured_at": meta["captured_at"],
               "cipher_bytes": meta["cipher_bytes"], "seconds": round(time.monotonic() - started, 1)}
    with open(dest / "receipts.jsonl", "a") as log:
        log.write(json.dumps({**receipt, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}) + "\n")
    return receipt


def drill_verdict(report: dict) -> str:
    """Every stated check decides the verdict; an unpaused restore could resume paid work on start."""
    ok = (report["integrity"] == "ok" and not report["count_mismatches"] and report["store_opens"]
          and report["store_left_db_unchanged"] and report["paused"])
    return "restore_verified" if ok else "restore_failed"


def logical_fingerprint(db_path: P) -> str:
    """Schema, stable headers and every row, streamed. The journal mode is deliberately excluded:
    opening Brain's store switches a backup's rollback-journal image to WAL without changing data."""
    digest = hashlib.sha256()
    with closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as db:
        for key in ("user_version", "application_id", "page_size", "auto_vacuum"):
            digest.update(repr(db.execute(f"pragma {key}").fetchone()).encode())
        tables = list(db.execute("select type, name, tbl_name, sql from sqlite_master order by type, name"))
        for row in tables:
            digest.update(repr(row).encode())
        for kind, name, _, _ in tables:
            if kind != "table":
                continue
            quoted = '"' + name.replace('"', '""') + '"'
            for row in db.execute(f"select * from {quoted}"):
                digest.update(repr(row).encode())
                digest.update(b"\n")
    return digest.hexdigest()


def table_counts(db_path: P) -> dict[str, int]:
    with closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as db:
        names = [r[0] for r in db.execute("select name from sqlite_master where type='table'")]
        return {n: db.execute(f'select count(*) from "{n}"').fetchone()[0] for n in names}


def drill(export: P, key: P, cert: P, work: P, repo: P = REPO) -> dict:
    """Restore an export into `work` (must not exist) and check it end to end."""
    started = time.monotonic()
    export, key, cert, work, repo = export.absolute(), key.absolute(), cert.absolute(), work.absolute(), repo.absolute()
    meta = json.loads(export.with_suffix(".json").read_text())
    validate_sidecar(meta)
    cipher = export.read_bytes()
    if hashlib.sha256(cipher).hexdigest() != meta["cipher_sha256"]:
        fail("cipher_sha256")
    work.mkdir(mode=0o700)
    (work / "extract").mkdir(mode=0o700)
    extracted = unpack(cipher, meta, key, cert, work / "extract")
    restored = work / "restored"
    code = (f'import {{restoreBackup}} from "{repo}/src/local-console/backup.ts";'
            f'console.log(JSON.stringify(restoreBackup({json.dumps(str(extracted / "manifest.json"))},{json.dumps(str(restored))}).manifest))')
    result = subprocess.run(["bun", "--no-env-file", "-e", code], capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        fail("restore_failed")
    manifest = json.loads(result.stdout.strip().splitlines()[-1])
    db = restored / "brain.sqlite"
    with closing(sqlite3.connect(f"file:{db}?mode=ro", uri=True)) as conn:
        integrity = conn.execute("pragma integrity_check").fetchone()[0]
        paused = conn.execute("select pause_intent from control where singleton = 1").fetchone()[0] == 1
    counts = table_counts(db)
    expected = manifest["watermarks"]["counts"]
    mismatched = sorted(t for t, n in expected.items() if counts.get(t) != n)
    # The current Brain store must open the restored data without changing it (on a copy).
    probe = work / "probe.sqlite"
    shutil.copyfile(db, probe)
    before = logical_fingerprint(probe)
    code = (f'import {{LocalConsoleStore}} from "{repo}/src/local-console/store.ts";'
            f'const s=new LocalConsoleStore({{path:{json.dumps(str(probe))},snapshots:{json.dumps(str(work / "snapshots"))}}});s.close();console.log("opened")')
    opened = subprocess.run(["bun", "--no-env-file", "-e", code], capture_output=True, text=True, timeout=300)
    report = {
        "backup_id": meta["backup_id"], "captured_at": meta["captured_at"],
        "integrity": integrity, "tables_checked": len(expected), "count_mismatches": mismatched,
        "paused": paused, "store_opens": opened.returncode == 0,
        "store_left_db_unchanged": opened.returncode == 0 and logical_fingerprint(probe) == before,
        "restored_to": str(restored), "seconds": round(time.monotonic() - started, 1),
    }
    return {"status": drill_verdict(report), **report}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="mode", required=True)
    for name in ("pull", "drill"):
        p = sub.add_parser(name)
        p.add_argument("--key", required=True)
        p.add_argument("--cert", required=True)
        p.add_argument("--repo", default=str(REPO))
    default_keys = str(P.home() / ".osborn/brain-cloud-backup/user-keys")
    sk = sub.add_parser("sync-user-keys")
    sk.add_argument("--keys", default=default_keys)
    du = sub.add_parser("destroy-user-key")
    for flag in ("--op-id", "--user", "--challenge", "--key"):
        du.add_argument(flag, required=True)
    du.add_argument("--key-version", type=int, required=True)
    du.add_argument("--keys", default=default_keys)
    se = sub.add_parser("serve-escrow")
    se.add_argument("--key", required=True)
    se.add_argument("--keys", default=default_keys)
    se.add_argument("--dest", default=str(P.home() / ".osborn/brain-cloud-backup/escrow-state"))
    sub.choices["pull"].add_argument("--dest", required=True)
    sub.choices["pull"].add_argument("--keep", type=int, default=30)
    sub.choices["pull"].add_argument("--transfer-timeout", type=int, default=TRANSFER_TIMEOUT, help="total TAT budget in seconds")
    sub.choices["pull"].add_argument("--transport", choices=("tat", "cos", "ssh"), default="tat", help="only tat is enabled")
    sub.choices["pull"].add_argument("--verifier", help="bundled backup-verifier.js (used instead of --repo)")
    sub.choices["drill"].add_argument("--export", required=True)
    sub.choices["drill"].add_argument("--work", required=True)
    a = parser.parse_args(argv)
    # launchd stops jobs with SIGTERM (logout, shutdown); turn it into SystemExit so decrypted work is removed.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        if a.mode == "sync-user-keys":
            result = sync_user_keys(TatFetcher(), P(a.keys))
        elif a.mode == "destroy-user-key":
            result = {"status": "key_destroyed", **destroy_user_key(P(a.keys), P(a.key).absolute(), a.op_id, a.user, a.key_version, a.challenge)}
        elif a.mode == "serve-escrow":
            result = serve_escrow(TatFetcher(), P(a.keys), P(a.key).absolute(), P(a.dest))
        elif a.mode == "pull":
            if a.transport != "tat":
                fail("transport_disabled")
            if a.transfer_timeout <= 0:
                fail("invalid_transfer_timeout")
            verifier = P(a.verifier).absolute() if a.verifier else None
            result = pull(TatFetcher(transfer_timeout=a.transfer_timeout), P(a.dest), P(a.key), P(a.cert), a.keep,
                          verify=lambda m: bun_verify(m, P(a.repo), verifier))
        else:
            result = drill(P(a.export), P(a.key), P(a.cert), P(a.work), P(a.repo))
    except PullError as refusal:
        print(json.dumps({"status": "refused", "error": refusal.args[0]}))
        return 2
    print(json.dumps(result))
    return 0 if result["status"] in ("pulled_verified", "up_to_date", "restore_verified", "keys_synced", "key_destroyed", "escrow_served") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
