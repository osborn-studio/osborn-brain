"""Unit tests for backup_export.py (no host access)."""

import importlib.util
import io
import lzma
import pathlib
import tarfile
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("backup_export", HERE / "backup_export.py")
be = importlib.util.module_from_spec(spec)
spec.loader.exec_module(be)

OLD = "backup-11111111-1111-4111-8111-111111111111"
NEW = "backup-22222222-2222-4222-8222-222222222222"


# Brain's BackupTargetStatus.state is "idle" | "running" | "succeeded" | "failed" (backup-control.ts).
def status(state="succeeded", latest=OLD, verified=True, complete="complete", error=None):
    return {"internal": {"configured": True, "state": state, "latest_backup_id": latest, "verified": verified,
                         "completeness": complete, "last_error": error}}


class WaitForBackup(unittest.TestCase):
    def run_wait(self, statuses, timeout=30):
        clock = {"t": 0.0}
        feed = iter(statuses)

        def read():
            return next(feed)

        def sleep(seconds):
            clock["t"] += seconds

        return be.wait_for_backup(read, previous=OLD, timeout=timeout, sleep=sleep, now=lambda: clock["t"])

    def test_returns_the_new_verified_complete_backup(self):
        self.assertEqual(self.run_wait([status(state="running"), status(state="running"), status(latest=NEW)]), NEW)

    def test_idle_before_any_run_is_not_success(self):
        with self.assertRaisesRegex(be.ExportError, "backup_timeout"):
            self.run_wait([status(state="idle", latest=NEW)] * 100, timeout=10)

    def test_the_previous_backup_is_never_accepted(self):
        with self.assertRaisesRegex(be.ExportError, "backup_timeout"):
            self.run_wait([status()] * 100, timeout=10)

    def test_unverified_incomplete_or_failed_backups_are_refused(self):
        for bad, code in ((status(latest=NEW, verified=False), "backup_not_verified"),
                          (status(latest=NEW, complete="unknown"), "backup_incomplete"),
                          (status(state="failed", error="io_error"), "backup_failed")):
            with self.subTest(code=code), self.assertRaisesRegex(be.ExportError, code):
                self.run_wait([status(state="running"), bad])


class Archive(unittest.TestCase):
    def make(self, root: pathlib.Path) -> pathlib.Path:
        d = root / NEW
        (d / "snapshots").mkdir(parents=True)
        (d / "manifest.json").write_text("{}")
        (d / "brain.sqlite").write_bytes(b"sqlite" * 100)
        (d / "snapshots" / "a.md").write_text("body")
        return d

    def test_archive_is_deterministic_and_rooted_at_the_backup_id(self):
        with tempfile.TemporaryDirectory() as t:
            d = self.make(pathlib.Path(t))
            one, two = pathlib.Path(t) / "one.tar.xz", pathlib.Path(t) / "two.tar.xz"
            be.build_archive(d, one)
            be.build_archive(d, two)
            first, second = one.read_bytes(), two.read_bytes()
            self.assertEqual(first, second)
            with tarfile.open(fileobj=io.BytesIO(lzma.decompress(first))) as tf:
                names = [m.name for m in tf.getmembers()]
                self.assertEqual(names, sorted(names))
                self.assertIn(f"{NEW}/manifest.json", names)
                self.assertIn(f"{NEW}/snapshots/a.md", names)
                for m in tf.getmembers():
                    self.assertEqual((m.uid, m.gid, m.mtime), (0, 0, 0))
                    self.assertEqual(m.mode, 0o700 if m.isdir() else 0o600)

    def test_links_and_special_files_are_refused(self):
        with tempfile.TemporaryDirectory() as t:
            d = self.make(pathlib.Path(t))
            (d / "link").symlink_to("manifest.json")
            with self.assertRaisesRegex(be.ExportError, "backup_member_type"):
                be.build_archive(d, pathlib.Path(t) / "out.tar.xz")

    def test_user_key_material_never_enters_an_archive(self):
        for name in ("user-keys", "sources/1.key", "x.key.cms"):
            with tempfile.TemporaryDirectory() as t:
                d = self.make(pathlib.Path(t))
                target = d / name
                target.parent.mkdir(parents=True, exist_ok=True)
                if name == "user-keys":
                    target.mkdir()
                else:
                    target.write_bytes(b"k" * 32)
                with self.subTest(name), self.assertRaisesRegex(be.ExportError, "backup_member_key_material"):
                    be.build_archive(d, pathlib.Path(t) / "out.tar.xz")

    def test_archive_is_streamed_with_bounded_compression_memory(self):
        # Preset 9 needs ~674 MiB to compress; the export service allows 256 MiB with no swap.
        self.assertLessEqual(be.XZ_PRESET, 6)
        source = (HERE / "backup_export.py").read_text()
        start = source.index("def build_archive(")
        body = source[start:source.index("\ndef ", start + 1)]
        for buffered in ("read_bytes", "lzma.compress", "BytesIO"):
            self.assertNotIn(buffered, body)


class Retention(unittest.TestCase):
    def test_keeps_the_newest_and_never_the_current(self):
        items = [("2026-09-2%dT00:00:00.000Z" % i, f"b{i}") for i in range(1, 8)]
        self.assertEqual(be.prune_plan(items, keep=3), ["b1", "b2", "b3", "b4"])
        self.assertEqual(be.prune_plan(items, keep=10), [])
        with self.assertRaisesRegex(be.ExportError, "invalid_keep"):
            be.prune_plan(items, keep=0)


class AbandonedWork(unittest.TestCase):
    def test_leftover_plaintext_and_partial_cipher_are_reclaimed_but_exports_stay(self):
        with tempfile.TemporaryDirectory() as t:
            out = pathlib.Path(t)
            for name in (".work-123.tar.xz", ".work-123.cms", ".work-9.tar.xz", "brain-20260927T193000Z-22222222.cms",
                         "brain-20260927T193000Z-22222222.json"):
                (out / name).write_bytes(b"x")
            self.assertEqual(sorted(be.reclaim_work(out)), [".work-123.cms", ".work-123.tar.xz", ".work-9.tar.xz"])
            self.assertEqual(sorted(p.name for p in out.iterdir()),
                             ["brain-20260927T193000Z-22222222.cms", "brain-20260927T193000Z-22222222.json"])

    def test_sigterm_runs_the_cleanup(self):
        source = (HERE / "backup_export.py").read_text()
        self.assertIn("signal.signal(signal.SIGTERM", source)
        start = source.index("def main(")
        self.assertIn("reclaim_work(OUT)", source[start:])


class Sidecar(unittest.TestCase):
    def test_sidecar_records_both_hashes_and_the_recipient(self):
        meta = be.sidecar_for(NEW, "2026-09-27T19:30:00.000Z", b"plain", b"cipher", "ab" * 32)
        self.assertEqual(meta["backup_id"], NEW)
        self.assertEqual(meta["plaintext_bytes"], 5)
        self.assertEqual(meta["cipher_bytes"], 6)
        self.assertEqual(len(meta["plaintext_sha256"]), 64)
        self.assertEqual(meta["recipient_sha256"], "ab" * 32)
        self.assertEqual(meta["format"], "tar+xz, CMS enveloped (AES-256-CBC, RSA recipient), DER")
        self.assertTrue(be.export_name(NEW, "2026-09-27T19:30:00.000Z").startswith("brain-20260927T193000Z-22222222"))


if __name__ == "__main__":
    unittest.main()
