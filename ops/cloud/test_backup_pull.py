"""Unit tests for backup_pull.py: chunking, selection, safe extraction and a full local round trip."""

import importlib.util
import io
import json
import lzma
import pathlib
import subprocess
import tarfile
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


bp = load("backup_pull")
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


class TatPolling(unittest.TestCase):
    def fake(self, states, output=b"hello"):
        import base64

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


if __name__ == "__main__":
    unittest.main()
