"""Unit tests for package_release.py (synthetic release trees; no Bun, no host)."""

import hashlib
import importlib.util
import io
import os
import pathlib
import tarfile
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pr = load("package_release")
ir = load("install_release")
RELEASE_ID = "b" * 64


def fake_release(root: pathlib.Path) -> pathlib.Path:
    release = root / "release"
    (release / "src/cli").mkdir(parents=True)
    (release / "release-manifest.json").write_text("{}")
    (release / "src/cli/brain-local-runtime.ts").write_text("export {}\n")
    return release


class Package(unittest.TestCase):
    def build(self, release: pathlib.Path, out: pathlib.Path, calls=None) -> dict:
        def verify(path, release_id):
            if calls is not None:
                calls.append((path, release_id))

        return pr.build_archive(release, RELEASE_ID, out, verify=verify)

    def test_is_deterministic_and_reports_its_hash(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            release = fake_release(root)
            first = self.build(release, root / "a.tar.gz")
            os.utime(release / "release-manifest.json", (1, 1))
            second = self.build(release, root / "b.tar.gz")
            a, b = (root / "a.tar.gz").read_bytes(), (root / "b.tar.gz").read_bytes()
            self.assertEqual(a, b)
            self.assertEqual(first["sha256"], hashlib.sha256(a).hexdigest())
            self.assertEqual(first, {**second, "archive": first["archive"]})

    def test_members_pass_the_installer_check_with_normalized_ownership(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            self.build(fake_release(root), root / "a.tar.gz")
            with tarfile.open(root / "a.tar.gz") as tf:
                members = tf.getmembers()
                ir.check_members(members)
                for m in members:
                    self.assertEqual((m.uid, m.gid, m.uname, m.gname, m.mtime), (0, 0, "", "", 0))
                    if m.name.startswith("release"):
                        self.assertEqual(m.mode, 0o500 if m.isdir() else 0o400)
                    else:
                        self.assertEqual(m.mode, 0o755 if m.isdir() else 0o644)

    def test_cloud_files_are_the_repository_sources(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            self.build(fake_release(root), root / "a.tar.gz")
            with tarfile.open(root / "a.tar.gz") as tf:
                for name in ir.CLOUD_FILES:
                    with self.subTest(name=name):
                        self.assertEqual(tf.extractfile(f"cloud/{name}").read(), (HERE / name).read_bytes())
                self.assertEqual(tf.extractfile("release/src/cli/brain-local-runtime.ts").read(), b"export {}\n")

    def test_verifies_the_release_before_packing(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            release = fake_release(root)
            calls = []
            self.build(release, root / "a.tar.gz", calls)
            self.assertEqual(calls, [(release, RELEASE_ID)])

            def refuse(path, release_id):
                raise pr.PackageError("release_not_verified")

            with self.assertRaisesRegex(pr.PackageError, "release_not_verified"):
                pr.build_archive(release, RELEASE_ID, root / "b.tar.gz", verify=refuse)
            self.assertFalse((root / "b.tar.gz").exists())

    def test_refuses_links_special_files_and_macos_metadata(self):
        for make, code in (
            (lambda r: (r / "link").symlink_to("release-manifest.json"), "release_member_type"),
            (lambda r: (r / "._release-manifest.json").write_bytes(b"x"), "release_member_metadata"),
            (lambda r: (r / "src/.DS_Store").write_bytes(b"x"), "release_member_metadata"),
        ):
            with tempfile.TemporaryDirectory() as d, self.subTest(code=code):
                root = pathlib.Path(d)
                release = fake_release(root)
                make(release)
                with self.assertRaisesRegex(pr.PackageError, code):
                    self.build(release, root / "a.tar.gz")

    def test_refuses_to_overwrite_an_existing_archive(self):
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            (root / "a.tar.gz").write_bytes(b"old")
            with self.assertRaisesRegex(pr.PackageError, "archive_exists"):
                self.build(fake_release(root), root / "a.tar.gz")
            self.assertEqual((root / "a.tar.gz").read_bytes(), b"old")


if __name__ == "__main__":
    unittest.main()
