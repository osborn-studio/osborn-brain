"""Unit tests for backup_pull.py: chunking, selection, safe extraction and a full local round trip."""

import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import lzma
import os
import pathlib
import shlex
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


bp = load("backup_pull")
bp.EXCLUDE_FROM_TIME_MACHINE = False
be = load("backup_export")
BID = "backup-22222222-2222-4222-8222-222222222222"


def keypair(root: pathlib.Path) -> tuple[pathlib.Path, pathlib.Path]:
    key, cert = root / "key.pem", root / "cert.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key), "-out", str(cert),
                    "-days", "1", "-subj", "/CN=test-backup"], check=True, capture_output=True)
    return key, cert


def backup_dir(root: pathlib.Path) -> pathlib.Path:
    d = root / "src" / BID
    (d / "snapshots").mkdir(parents=True)
    (d / "manifest.json").write_text(json.dumps({"backup_id": BID}))
    (d / "brain.sqlite").write_bytes(b"sqlite-bytes" * 5000)
    (d / "snapshots" / "a.md").write_text("body")
    return d


def archive_bytes(root: pathlib.Path) -> bytes:
    out = root / "archive.tar.xz"
    be.build_archive(backup_dir(root), out)
    return out.read_bytes()


def encrypt_bytes(plaintext: bytes, cert: pathlib.Path, root: pathlib.Path) -> bytes:
    source, target = root / "plain.bin", root / "cipher.cms"
    source.write_bytes(plaintext)
    be.encrypt_file(source, target, cert)
    return target.read_bytes()


class Planning(unittest.TestCase):
    def test_chunks_fit_the_tat_output_limit(self):
        self.assertLessEqual(4 * ((bp.CHUNK + 2) // 3), 24576)
        self.assertEqual(bp.chunk_plan(0), [])
        self.assertEqual(bp.chunk_plan(bp.CHUNK * 2 + 5), [(0, bp.CHUNK), (bp.CHUNK, bp.CHUNK), (2 * bp.CHUNK, 5)])

    def test_newest_export_is_chosen_by_timestamped_name(self):
        names = ["brain-20260926T193000Z-aaaaaaaa.cms", "brain-20260927T193000Z-bbbbbbbb.cms", "other.txt",
                 "brain-20260927T193000Z-bbbbbbbb.json"]
        self.assertEqual(bp.newest_export(names), "brain-20260927T193000Z-bbbbbbbb.cms")
        self.assertIsNone(bp.newest_export(["x.cms"]))

    def test_sidecar_is_validated(self):
        good = be.sidecar_for(BID, "2026-09-27T19:30:00.000Z", b"p", b"c", "ab" * 32)
        bp.validate_sidecar(good)
        for key, value in (("cipher_sha256", "zz"), ("cipher_bytes", bp.MAX_CIPHER + 1), ("backup_id", "../x"), ("format", "zip")):
            with self.subTest(key=key), self.assertRaisesRegex(bp.PullError, "sidecar_invalid"):
                bp.validate_sidecar({**good, key: value})


class Extraction(unittest.TestCase):
    def test_extracts_one_backup_root_with_private_modes(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            archive = lzma.decompress(archive_bytes(root))
            target = root / "out"
            target.mkdir(mode=0o700)
            extracted = bp.safe_extract(archive, target)
            self.assertEqual(extracted, target / BID)
            self.assertEqual((extracted / "snapshots" / "a.md").read_text(), "body")
            self.assertEqual((extracted / "brain.sqlite").stat().st_mode & 0o777, 0o600)
            self.assertEqual((extracted / "snapshots").stat().st_mode & 0o777, 0o700)

    def test_refuses_escapes_links_and_multiple_roots(self):
        def tar_with(*members):
            raw = io.BytesIO()
            with tarfile.open(fileobj=raw, mode="w") as tf:
                for name, kind in members:
                    info = tarfile.TarInfo(name)
                    info.type = kind
                    tf.addfile(info, io.BytesIO(b"") if kind == tarfile.REGTYPE else None)
            return raw.getvalue()

        cases = [
            tar_with((BID, tarfile.DIRTYPE), (f"{BID}/../evil", tarfile.REGTYPE)),
            tar_with((BID, tarfile.DIRTYPE), (f"{BID}/link", tarfile.SYMTYPE)),
            tar_with((BID, tarfile.DIRTYPE), ("backup-other/x", tarfile.REGTYPE)),
            tar_with(("/abs", tarfile.REGTYPE)),
        ]
        for archive in cases:
            with tempfile.TemporaryDirectory() as t, self.subTest(), self.assertRaisesRegex(bp.PullError, "archive_member"):
                target = pathlib.Path(t) / "out"
                target.mkdir(mode=0o700)
                bp.safe_extract(archive, target)


class RoundTrip(unittest.TestCase):
    def test_pull_decrypts_verifies_and_keeps_the_newest(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            remote = root / "remote"
            remote.mkdir()
            plaintext = archive_bytes(root)
            cipher = encrypt_bytes(plaintext, cert, root)
            name = be.export_name(BID, "2026-09-27T19:30:00.000Z")
            (remote / name).write_bytes(cipher)
            meta = be.sidecar_for(BID, "2026-09-27T19:30:00.000Z", plaintext, cipher, "ab" * 32)
            (remote / (name[:-4] + ".json")).write_text(json.dumps(meta))
            dest = root / "dest"
            verified = []

            def verifier(manifest: pathlib.Path) -> dict:
                verified.append(manifest)
                return {"backup_id": BID, "completeness": {"complete": True}}

            receipt = bp.pull(bp.LocalFetcher(remote), dest, key, cert, keep=30, verify=verifier)
            self.assertEqual((receipt["status"], receipt["export"], receipt["backup_id"]), ("pulled_verified", name, BID))
            self.assertEqual((dest / name).read_bytes(), cipher)
            self.assertEqual((dest / name).stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(verified), 1)
            self.assertFalse(list(dest.glob("work-*")), "decrypted plaintext must not stay on disk")
            self.assertFalse((dest / ".pull.partial").exists())
            again = bp.pull(bp.LocalFetcher(remote), dest, key, cert, keep=30, verify=verifier)
            self.assertEqual(again["status"], "up_to_date")
            # An interrupted earlier run left the ciphertext without its sidecar: repair it.
            (dest / (name[:-4] + ".json")).unlink()
            repaired = bp.pull(bp.LocalFetcher(remote), dest, key, cert, keep=30, verify=verifier)
            self.assertEqual(repaired["status"], "up_to_date")
            self.assertEqual(json.loads((dest / (name[:-4] + ".json")).read_text()), meta)

    def test_a_tampered_cipher_is_refused_and_not_kept(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            remote = root / "remote"
            remote.mkdir()
            plaintext = archive_bytes(root)
            cipher = encrypt_bytes(plaintext, cert, root)
            name = be.export_name(BID, "2026-09-27T19:30:00.000Z")
            (remote / name).write_bytes(cipher[:-1] + bytes([cipher[-1] ^ 1]))
            (remote / (name[:-4] + ".json")).write_text(json.dumps(be.sidecar_for(BID, "2026-09-27T19:30:00.000Z", plaintext, cipher, "ab" * 32)))
            dest = root / "dest"
            with self.assertRaisesRegex(bp.PullError, "cipher_sha256"):
                bp.pull(bp.LocalFetcher(remote), dest, key, cert, keep=30, verify=lambda m: {})
            self.assertFalse((dest / name).exists())
            self.assertFalse((dest / ".pull.partial").exists())


class Resume(unittest.TestCase):
    name = "brain-20260927T193000Z-22222222.cms"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        self.dest = self.root / "dest"
        self.partial = self.dest / ".pull.partial"
        self.data = b"a" * bp.CHUNK + b"b" * bp.CHUNK + b"end"
        self.fetcher = bp.LocalFetcher(self.root)
        self.publish(self.data)
        self.log = io.StringIO()
        redirect = contextlib.redirect_stderr(self.log)
        redirect.__enter__()
        self.addCleanup(redirect.__exit__, None, None, None)

    def publish(self, data):
        self.meta = be.sidecar_for(BID, "2026-09-27T19:30:00.000Z", b"p", data, "ab" * 32)
        (self.root / self.name).write_bytes(data)
        (self.root / self.name).with_suffix(".json").write_text(json.dumps(self.meta))

    def interrupt(self):
        read = self.fetcher.read_chunk

        def interrupted(name, offset, length):
            if offset == 2 * bp.CHUNK:
                raise bp.PullError("transfer_timeout")
            return read(name, offset, length)

        with mock.patch.object(self.fetcher, "read_chunk", interrupted), self.assertRaisesRegex(bp.PullError, "transfer_timeout"):
            bp.pull(self.fetcher, self.dest, self.root / "unused", self.root / "unused")
        self.assertEqual(self.partial.stat().st_mode & 0o777, 0o600)
        self.assertEqual(sorted(p.name for p in self.dest.iterdir()), [".pull.lock", ".pull.partial"])

    def resume(self, offsets):
        with mock.patch.object(self.fetcher, "read_chunk", wraps=self.fetcher.read_chunk) as read:
            result = bp.download_cipher(self.fetcher, self.name, self.meta, self.partial)
        self.assertEqual(result, (self.root / self.name).read_bytes())
        self.assertEqual([call.args[1] for call in read.call_args_list], offsets)

    def test_restart_reuses_only_valid_records_and_reports_counts(self):
        self.interrupt()
        self.resume([2 * bp.CHUNK])
        event = json.loads(self.log.getvalue().splitlines()[-1])
        self.assertEqual((event["reused_bytes"], event["verified_bytes"]), (2 * bp.CHUNK, len(self.data)))
        cache = bytearray(self.partial.read_bytes())
        cache[cache.index(b"a" * 40)] ^= 1
        self.partial.write_bytes(cache[:-1])
        self.resume([0, 2 * bp.CHUNK])

    def test_new_sidecar_hash_discards_old_prefix(self):
        self.interrupt()
        self.publish(b"x" + self.data[1:])
        self.resume([0, bp.CHUNK, 2 * bp.CHUNK])

    def test_short_read_stops_before_next_offset(self):
        self.dest.mkdir()
        with mock.patch.object(self.fetcher, "read_chunk", return_value=b"x") as read:
            with self.assertRaisesRegex(bp.PullError, "chunk_length"):
                bp.download_cipher(self.fetcher, self.name, self.meta, self.partial)
        read.assert_called_once_with(self.name, 0, bp.CHUNK)

    def test_partial_symlink_is_never_followed(self):
        self.dest.mkdir()
        self.partial.symlink_to(self.root / self.name)
        with self.assertRaises(OSError):
            bp.download_cipher(self.fetcher, self.name, self.meta, self.partial)
        self.assertEqual((self.root / self.name).read_bytes(), self.data)

    def test_partial_hardlink_cannot_truncate_a_backup(self):
        self.dest.mkdir()
        os.link(self.root / self.name, self.partial)
        with self.assertRaisesRegex(bp.PullError, "unsafe_partial"):
            bp.download_cipher(self.fetcher, self.name, self.meta, self.partial)
        self.assertEqual((self.root / self.name).read_bytes(), self.data)


class LogicalFingerprint(unittest.TestCase):
    def test_journal_mode_changes_are_not_data_changes(self):
        import sqlite3

        with tempfile.TemporaryDirectory() as t:
            db_path = pathlib.Path(t) / "brain.sqlite"
            db = sqlite3.connect(db_path)
            db.execute("pragma journal_mode = delete")
            db.execute("create table t (id integer primary key, v text)")
            db.executemany("insert into t values (?, ?)", [(i, f"v{i}") for i in range(100)])
            db.commit()
            db.close()
            before = bp.logical_fingerprint(db_path)
            db = sqlite3.connect(db_path)
            db.execute("pragma journal_mode = wal")
            db.close()
            self.assertEqual(bp.logical_fingerprint(db_path), before)
            db = sqlite3.connect(db_path)
            db.execute("update t set v = 'changed' where id = 7")
            db.commit()
            db.close()
            self.assertNotEqual(bp.logical_fingerprint(db_path), before)


class Retention(unittest.TestCase):
    def test_nonpositive_keep_is_refused_before_any_write(self):
        with tempfile.TemporaryDirectory() as t:
            dest = pathlib.Path(t) / "dest"
            for keep in (0, -1):
                with self.subTest(keep=keep), self.assertRaisesRegex(bp.PullError, "invalid_keep"):
                    bp.pull(bp.LocalFetcher(pathlib.Path(t)), dest, pathlib.Path("k"), pathlib.Path("c"), keep=keep, verify=lambda m: {})
            self.assertFalse(dest.exists())


class RelativePaths(unittest.TestCase):
    def test_a_relative_destination_reaches_brain_as_an_absolute_manifest_path(self):
        import os

        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            remote = root / "remote"
            remote.mkdir()
            plaintext = archive_bytes(root)
            cipher = encrypt_bytes(plaintext, cert, root)
            name = be.export_name(BID, "2026-09-27T19:30:00.000Z")
            (remote / name).write_bytes(cipher)
            (remote / (name[:-4] + ".json")).write_text(json.dumps(be.sidecar_for(BID, "2026-09-27T19:30:00.000Z", plaintext, cipher, "ab" * 32)))
            seen = []

            def verifier(manifest):
                seen.append(manifest)
                return {"backup_id": BID, "completeness": {"complete": True}}

            previous = os.getcwd()
            os.chdir(root)
            try:
                receipt = bp.pull(bp.LocalFetcher(remote), pathlib.Path("relative-dest"), key, cert, keep=30, verify=verifier)
            finally:
                os.chdir(previous)
            self.assertEqual(receipt["status"], "pulled_verified")
            self.assertTrue(seen[0].is_absolute())


class AbandonedPullWork(unittest.TestCase):
    def test_leftover_decrypted_work_is_reclaimed_under_the_pull_lock(self):
        with tempfile.TemporaryDirectory() as t:
            dest = pathlib.Path(t)
            (dest / "work-123" / BID).mkdir(parents=True)
            (dest / "work-123" / BID / "brain.sqlite").write_bytes(b"plaintext")
            (dest / "brain-20260927T193000Z-22222222.cms").write_bytes(b"c")
            with bp.pull_lock(dest):
                self.assertEqual(bp.reclaim_pull_work(dest), ["work-123"])
                with self.assertRaisesRegex(bp.PullError, "pull_already_running"), bp.pull_lock(dest):
                    pass
            self.assertEqual(sorted(p.name for p in dest.iterdir()), [".pull.lock", "brain-20260927T193000Z-22222222.cms"])

    def test_sigterm_runs_the_cleanup(self):
        source = (HERE / "backup_pull.py").read_text()
        self.assertIn("signal.signal(signal.SIGTERM", source)
        start = source.index("def pull(")
        body = source[start:source.index("\ndef ", start + 1)]
        self.assertIn("pull_lock(dest)", body)
        self.assertIn("reclaim_pull_work(dest)", body)


class TatReads(unittest.TestCase):
    name = "brain-20260927T193000Z-22222222.cms"

    @staticmethod
    def frame(data, offset=0):
        return f"{offset} {hashlib.sha256(data).hexdigest()} {base64.b64encode(data).decode()}"

    def test_host_command_reads_one_range_with_header_inside_output_limit(self):
        with tempfile.TemporaryDirectory() as t, mock.patch.object(bp, "REMOTE", t):
            data = bytes(range(256)) * 75
            (pathlib.Path(t) / self.name).write_bytes(data)
            output = []

            def fake(*args):
                if args[1] == "RunCommand":
                    script = base64.b64decode(args[args.index("--Content") + 1]).decode()
                    output.append(subprocess.check_output(shlex.split(script)))
                    return {"InvocationId": "inv"}
                result = {"Output": base64.b64encode(output[-1]).decode(), "ExitCode": 0, "Dropped": 0}
                return {"InvocationTaskSet": [{"TaskStatus": "SUCCESS", "TaskResult": result}]}

            fetcher = bp.TatFetcher(tccli=fake, sleep=lambda _: None)
            for offset, length in bp.chunk_plan(len(data)):
                self.assertEqual(fetcher.read_chunk(self.name, offset, length), data[offset:offset + length])
                self.assertLessEqual(len(output[-1]), 24576)

    def test_retries_the_same_offset_after_corruption_timeout_or_truncation(self):
        good = self.frame(b"abc")
        for bad in (good[:-4] + "ZGVm", good + "!", self.frame(b"ab"), self.frame(b"abc", 1),
                    subprocess.TimeoutExpired("secret", 120), bp.PullError("tat_timeout")):
            sleep = mock.Mock()
            fetcher = bp.TatFetcher(tccli=mock.Mock(), sleep=sleep)
            with self.subTest(bad=bad), mock.patch.object(fetcher, "_run", side_effect=[bad, good]) as run:
                with contextlib.redirect_stderr(io.StringIO()) as log:
                    self.assertEqual(fetcher.read_chunk(self.name, 0, 3), b"abc")
                self.assertEqual(run.call_args_list[0], run.call_args_list[1])
                sleep.assert_called_once_with(2)
                self.assertNotIn("secret", log.getvalue())
                self.assertNotIn(good, log.getvalue())

    def test_dropped_output_fails_after_three_attempts_even_if_payload_looks_valid(self):
        result = {"ExitCode": 0, "Output": base64.b64encode(self.frame(b"abc").encode()).decode(), "Dropped": 1}
        responses = [{"InvocationId": "inv"}, {"InvocationTaskSet": [{"TaskStatus": "SUCCESS", "TaskResult": result}]}]
        fake = mock.Mock(side_effect=responses * 3)
        fetcher = bp.TatFetcher(tccli=fake, sleep=lambda _: None)
        with self.assertRaisesRegex(bp.PullError, "tat_truncated"):
            fetcher.read_chunk(self.name, 0, 3)
        self.assertEqual(fake.call_count, 6)

    def test_total_budget_caps_subprocess_and_poll_sleep_without_another_call(self):
        now = [10]
        with mock.patch.object(bp.time, "monotonic", side_effect=lambda: now[0]), mock.patch.object(bp.subprocess, "run") as run:
            run.return_value.stdout = '{"InvocationId":"inv"}'
            fetcher = bp.TatFetcher(sleep=lambda seconds: now.append(now.pop() + seconds), transfer_timeout=1)
            with self.assertRaisesRegex(bp.PullError, "transfer_timeout"):
                fetcher.list()
            self.assertEqual(now, [11])
            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args.kwargs["timeout"], 1)

    def test_unapproved_transports_and_invalid_timeout_fail_before_access(self):
        with mock.patch.object(bp, "TatFetcher") as fetcher, mock.patch.object(bp.signal, "signal"):
            for args in (["--transport", "cos"], ["--transport", "ssh"], ["--transfer-timeout", "0"]):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(bp.main(["pull", "--dest", ".", "--key", "unused", "--cert", "unused", *args]), 2)
            fetcher.assert_not_called()


class TatPolling(unittest.TestCase):
    def fake(self, states, output=b"hello"):
        calls = {"describe": 0}

        def tccli(*args):
            if args[1] == "RunCommand":
                return {"InvocationId": "inv-1"}
            state = states[min(calls["describe"], len(states) - 1)]
            calls["describe"] += 1
            result = {"ExitCode": 0, "Output": base64.b64encode(output).decode()} if state == "SUCCESS" else {}
            return {"InvocationTaskSet": [{"TaskStatus": state, "TaskResult": result}]}

        return bp.TatFetcher(tccli=tccli, sleep=lambda _: None), calls

    def test_delayed_delivery_keeps_polling_until_success(self):
        fetcher, calls = self.fake(["DELIVER_DELAYED", "DELIVERING", "RUNNING", "SUCCESS"])
        self.assertEqual(fetcher._run("echo hello"), "hello")
        self.assertEqual(calls["describe"], 4)

    def test_terminal_failures_stop(self):
        for state in ("FAILED", "TIMEOUT", "CANCELLED"):
            fetcher, _ = self.fake([state])
            with self.subTest(state=state), self.assertRaisesRegex(bp.PullError, "tat_command_failed"):
                fetcher._run("echo")


class BundledVerifier(unittest.TestCase):
    def test_a_bundled_verifier_is_used_when_given(self):
        import shutil

        if not shutil.which("bun"):
            self.skipTest("bun not on PATH")
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            good = root / "good.js"
            good.write_text('console.log(JSON.stringify({backup_id: process.argv[3], argv: process.argv.slice(2)}))')
            result = bp.bun_verify(root / "manifest.json", verifier=good)
            self.assertEqual(result["argv"], ["verify", str(root / "manifest.json")])
            bad = root / "bad.js"
            bad.write_text('console.log(JSON.stringify({status: "refused", error: "integrity_mismatch"})); process.exit(1)')
            with self.assertRaisesRegex(bp.PullError, "verify_backup_failed"):
                bp.bun_verify(root / "manifest.json", verifier=bad)


class DrillVerdict(unittest.TestCase):
    def test_every_stated_check_decides_the_verdict(self):
        good = {"integrity": "ok", "count_mismatches": [], "store_opens": True, "store_left_db_unchanged": True, "paused": True}
        self.assertEqual(bp.drill_verdict(good), "restore_verified")
        for key, value in (("integrity", "bad"), ("count_mismatches", ["jobs"]), ("store_opens", False),
                           ("store_left_db_unchanged", False), ("paused", False)):
            with self.subTest(key=key):
                self.assertEqual(bp.drill_verdict({**good, key: value}), "restore_failed")



USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
OP = "00000000-0000-4000-8000-000000000001"
CHALLENGE = "00000000-0000-4000-8000-000000001001"


def host_with_keys(root: pathlib.Path, cert: pathlib.Path) -> pathlib.Path:
    """A host export directory with encrypted escrow blobs for two users and an escrow spool."""
    host = root / "host"
    for user in (USER_A, USER_B):
        (host / "escrow" / "user-keys" / user).mkdir(parents=True)
        for version in (1, 2):
            (host / "escrow" / "user-keys" / user / f"{version}.key.cms").write_bytes(encrypt_bytes(bytes([version]) * 32, cert, root))
    for part in ("requests", "receipts", "ops", "acks"):
        (host / "escrow" / "spool" / part).mkdir(parents=True)
    return host


def verify_signature(cert: pathlib.Path, root: pathlib.Path, receipt: dict) -> bool:
    pub = root / "pub.pem"
    pub.write_bytes(subprocess.run(["openssl", "x509", "-in", str(cert), "-pubkey", "-noout"], capture_output=True, check=True).stdout)
    message = root / "message.bin"
    message.write_bytes(bp.canonical_json({k: receipt[k] for k in ("op_id", "user", "key_version", "challenge", "destroyed_at")}))
    signature = root / "sig.bin"
    signature.write_bytes(__import__("base64").b64decode(receipt["signature"]))
    return subprocess.run(["openssl", "dgst", "-sha256", "-verify", str(pub), "-signature", str(signature), str(message)],
                          capture_output=True).returncode == 0


class UserKeyEscrow(unittest.TestCase):
    """Spec 7.4: the Mac keeps encrypted key copies, destroys them on request and signs the proof."""

    def test_sync_pulls_blobs_with_private_modes_and_never_pulls_an_erased_user(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            host = host_with_keys(root, cert)
            keys = root / "mac" / "user-keys"
            result = bp.sync_user_keys(bp.LocalFetcher(host), keys)
            self.assertEqual(len(result["pulled"]), 4)
            self.assertTrue((keys / "README.txt").is_file())
            self.assertEqual((keys / USER_A / "1.key.cms").stat().st_mode & 0o777, 0o600)
            self.assertEqual(bp.sync_user_keys(bp.LocalFetcher(host), keys)["pulled"], [])
            bp.destroy_user_key(keys, key, OP, USER_A, 2, CHALLENGE)
            self.assertFalse((keys / USER_A).exists())
            again = bp.sync_user_keys(bp.LocalFetcher(host), keys)
            self.assertEqual(again["skipped_erased"], [USER_A])
            self.assertFalse((keys / USER_A).exists())
            self.assertTrue((keys / USER_B / "2.key.cms").is_file())

    def test_the_stored_blob_is_the_key_and_only_the_owner_key_reads_it(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            host = host_with_keys(root, cert)
            bp.sync_user_keys(bp.LocalFetcher(host), root / "k")
            plain = bp.decrypt((root / "k" / USER_A / "2.key.cms").read_bytes(), key, cert)
            self.assertEqual(plain, bytes([2]) * 32)

    def test_destroy_is_signed_idempotent_and_removes_every_version(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            keys = root / "k"
            bp.sync_user_keys(bp.LocalFetcher(host_with_keys(root, cert)), keys)
            first = bp.destroy_user_key(keys, key, OP, USER_A, 2, CHALLENGE, now=lambda: "2026-10-21T00:00:00.000Z")
            self.assertTrue(verify_signature(cert, root, first))
            self.assertEqual(first["destroyed_at"], "2026-10-21T00:00:00.000Z")
            self.assertFalse((keys / USER_A).exists())
            # A lost reply is asked again: same receipt, same destroyed_at, still valid.
            second = bp.destroy_user_key(keys, key, OP, USER_A, 2, CHALLENGE, now=lambda: "2030-01-01T00:00:00.000Z")
            self.assertEqual(second, first)
            # Another op cannot reuse the erased user's slot; the signature does not verify for changed fields.
            with self.assertRaisesRegex(bp.PullError, "destroy_op_mismatch"):
                bp.destroy_user_key(keys, key, "00000000-0000-4000-8000-000000000002", USER_A, 2, CHALLENGE)
            forged = {**first, "challenge": "00000000-0000-4000-8000-000000009999"}
            self.assertFalse(verify_signature(cert, root, forged))
            for bad in (("x", USER_A, 1, CHALLENGE), (OP, "nope", 1, CHALLENGE), (OP, USER_A, 0, CHALLENGE), (OP, USER_A, 1, "c")):
                with self.assertRaisesRegex(bp.PullError, "destroy_request_invalid"):
                    bp.destroy_user_key(keys, key, *bad)

    def test_serve_escrow_answers_requests_once_and_keeps_the_mac_copies(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            host = host_with_keys(root, cert)
            keys = root / "mac" / "user-keys"
            bp.sync_user_keys(bp.LocalFetcher(host), keys)
            (host / "escrow" / "spool" / "requests" / f"{OP}.json").write_text(
                json.dumps({"op_id": OP, "user": USER_A, "key_version": 2, "challenge": CHALLENGE}))
            (host / "escrow" / "spool" / "ops" / f"{OP}.json").write_text(json.dumps({"op_id": OP}))
            (host / "escrow" / "spool" / "tombstones.log").write_text("line\n")
            fetcher = bp.LocalFetcher(host)
            dest = root / "mac" / "state"
            result = bp.serve_escrow(fetcher, keys, key, dest)
            self.assertEqual(result["served"], [OP])
            receipt = json.loads((host / "escrow" / "spool" / "receipts" / f"{OP}.json").read_text())
            self.assertTrue(verify_signature(cert, root, receipt))
            self.assertFalse((keys / USER_A).exists())
            ack = json.loads((host / "escrow" / "spool" / "acks" / f"{OP}.json").read_text())
            import hashlib
            self.assertEqual(ack["sha256"], hashlib.sha256((host / "escrow" / "spool" / "ops" / f"{OP}.json").read_bytes()).hexdigest())
            self.assertEqual((dest / "tombstones.log").read_text(), "line\n")
            self.assertTrue((dest / "erase-ops" / f"{OP}.json").is_file())
            self.assertEqual(bp.serve_escrow(fetcher, keys, key, dest)["served"], [])
            # No durable destination, or no operation record on the spool: nothing is destroyed.
            other = "00000000-0000-4000-8000-000000000002"
            (host / "escrow" / "spool" / "requests" / f"{other}.json").write_text(
                json.dumps({"op_id": other, "user": USER_B, "key_version": 2, "challenge": CHALLENGE}))
            with self.assertRaisesRegex(bp.PullError, "escrow_dest_required"):
                bp.serve_escrow(fetcher, keys, key, None)
            with self.assertRaisesRegex(bp.PullError, "escrow_op_missing"):
                bp.serve_escrow(fetcher, keys, key, dest)
            self.assertTrue((keys / USER_B / "2.key.cms").is_file())

    def test_acknowledged_state_is_durable_down_to_the_directory(self):
        from unittest import mock
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            host = host_with_keys(root, cert)
            keys = root / "k"
            bp.sync_user_keys(bp.LocalFetcher(host), keys)
            synced = []
            real = bp.fsync_dir
            with mock.patch.object(bp, "fsync_dir", side_effect=lambda p: (synced.append(pathlib.Path(p)), real(p))[1]):
                bp.write_private(root / "x.json", b"{}")
                bp._destroy_user_key(keys, key, OP, USER_A, 2, CHALLENGE, bp._now)
            self.assertIn(root, synced)                     # the renamed file's directory
            self.assertGreaterEqual(synced.count(keys), 2)   # key unlinks, then the erased-user marker

    def test_tat_reads_complete_files_in_chunks(self):
        data = bytes(range(256)) * 200  # 51 200 bytes: three chunks of at most 18 000
        calls = []

        class Fake(bp.TatFetcher):
            def _run(self, script):
                calls.append(script)
                offset = int(re.search(r"tail -c \+(\d+)", script).group(1)) - 1
                return base64.b64encode(data[offset:offset + bp.CHUNK]).decode()

        import base64, re
        self.assertEqual(Fake(tccli=lambda *a: {}).read_bytes("escrow-spool/tombstones.log"), data)
        self.assertEqual(len(calls), 3)

    def test_sync_and_destroy_share_one_lock_so_a_pull_cannot_resurrect_a_key(self):
        import fcntl, threading, time
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            key, cert = keypair(root)
            host = host_with_keys(root, cert)
            keys = root / "k"
            bp.keys_home(keys)
            started = threading.Event()
            done = []
            with open(keys / ".escrow.lock", "a+") as held:
                fcntl.flock(held, fcntl.LOCK_EX)  # another operation holds the lock

                def pull():
                    started.set()
                    bp.sync_user_keys(bp.LocalFetcher(host), keys)
                    done.append(1)

                worker = threading.Thread(target=pull)
                worker.start()
                started.wait()
                time.sleep(0.3)
                self.assertEqual(done, [], "the pull waits for the lock")
                bp._destroy_user_key(keys, key, OP, USER_A, 2, CHALLENGE, bp._now)  # inside the lock holder
                fcntl.flock(held, fcntl.LOCK_UN)
            worker.join(10)
            self.assertEqual(done, [1])
            self.assertFalse((keys / USER_A).exists(), "the erased user was not pulled back")
            self.assertTrue((keys / USER_B / "1.key.cms").exists())

    def test_escrow_paths_resolve_into_the_service_data_tree_and_exports_stay_in_backups(self):
        fetcher = bp.TatFetcher(tccli=lambda *a: {})
        self.assertEqual(fetcher._rel("escrow/spool/requests"), "/var/lib/osborn-brain/escrow/spool/requests")
        self.assertEqual(fetcher._rel("brain-20260926T193000Z-aaaaaaaa.json"), "/var/backups/osborn-brain/brain-20260926T193000Z-aaaaaaaa.json")

    def test_remote_names_are_confined_to_the_export_directory(self):
        fetcher = bp.TatFetcher(tccli=lambda *a: {})
        for bad in ("../etc/passwd", "a/../../b", "x y", "$(id)", ""):
            with self.assertRaisesRegex(bp.PullError, "remote_name_invalid"):
                fetcher.listdir(bad)


if __name__ == "__main__":
    unittest.main()
