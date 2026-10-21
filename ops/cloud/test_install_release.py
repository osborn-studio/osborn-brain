"""Unit tests for the pure parts of install_release.py (no host access)."""

import importlib.util
import io
import json
import pathlib
import sqlite3
import tarfile
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("install_release", HERE / "install_release.py")
ir = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ir)

RELEASE = "/opt/osborn-brain/release-scale-1b137206e7fa"


def cloud_files() -> dict:
    return {name: (HERE / name).read_text() for name in ir.CLOUD_FILES}


LIVE = HERE / "fixtures/live-2026-09-27"


def member(name: str, kind=tarfile.REGTYPE, size=1, mode=0o400) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name)
    info.type = kind
    info.size = size if kind == tarfile.REGTYPE else 0
    info.mode = mode if kind == tarfile.REGTYPE else 0o500
    return info


def valid_members() -> list:
    members = [member("release", tarfile.DIRTYPE), member("release/release-manifest.json"), member("cloud", tarfile.DIRTYPE),
               member("cloud/osborn-brain.service.d", tarfile.DIRTYPE)]
    members += [member(f"cloud/{f}", mode=0o644) for f in ir.CLOUD_FILES]
    return members


def config() -> dict:
    return {
        "schema_version": 1,
        "runtime_root": "/var/lib/osborn-brain/state",
        "provider": {"kind": "deepseek-api", "model": "deepseek-flash", "transport": "unix-egress"},
        "cloud_machine": {"owner": "o", "producer_commit": "c", "max_jobs": 22, "pending_feedback": False},
        "dependencies": {
            "bun": {"path": "/opt/osborn-brain/bin/bun", "version": "1.3.13"},
            "curator": {"package_root": "/opt/osborn-brain/release-old/curator",
                        "release_manifest": "/opt/osborn-brain/release-old/curator-release/release.json",
                        "version": "v", "release_digest": "d"},
        },
    }


class Members(unittest.TestCase):
    def test_accepts_release_and_cloud_trees(self):
        ir.check_members(valid_members())

    def test_refuses_escapes_links_metadata_and_duplicates(self):
        cases = {
            "archive_member_path": [member("/etc/passwd"), member("release/../x"), member("other/file"), member("release//x")],
            "archive_member_metadata": [member("release/._x"), member("cloud/.DS_Store")],
            "archive_member_type": [member("release/link", tarfile.SYMTYPE), member("release/hard", tarfile.LNKTYPE)],
            "archive_member_size": [member("release/big", size=ir.MEMBER_MAX_BYTES + 1)],
            "archive_member_mode": [member("release/w", mode=0o622), member("release/s", mode=0o4400)],
        }
        for code, bad in cases.items():
            for m in bad:
                with self.subTest(code=code, name=m.name), self.assertRaisesRegex(ir.InstallError, code):
                    ir.check_members([*valid_members(), m])
        with self.assertRaisesRegex(ir.InstallError, "archive_member_duplicate"):
            ir.check_members([*valid_members(), member("release/release-manifest.json")])

    def test_requires_manifest_and_every_cloud_file(self):
        for missing in ("release/release-manifest.json", "cloud/osborn-brain.logrotate"):
            with self.subTest(missing=missing), self.assertRaisesRegex(ir.InstallError, "archive_member_missing"):
                ir.check_members([m for m in valid_members() if m.name != missing])


class Units(unittest.TestCase):
    def test_rendered_units_match_the_live_host_byte_for_byte(self):
        # Captured read-only from Daoplatform on 2026-09-27 (uid 996, release-scale-1b137206e7fa).
        rendered = ir.render_units(cloud_files(), 996, RELEASE)
        for name, text in rendered.items():
            if name != "osborn-brain.service":
                with self.subTest(name=name):
                    self.assertEqual(text, (LIVE / name).read_text())

    def test_base_unit_differs_from_live_only_by_description_and_file_size_cap(self):
        live = (LIVE / "osborn-brain.service").read_text().splitlines()
        ours = [line for line in cloud_files()["osborn-brain.service"].splitlines() if not line.startswith("#")]
        changed = sorted(set(live) ^ set(ours))
        self.assertEqual(changed, sorted([
            "Description=OSBORN Brain isolated idle bootstrap f961996", "Description=OSBORN Brain cloud runtime",
            "LimitFSIZE=16M", "LimitFSIZE=4G",
        ]))

    def test_base_unit_keeps_isolation_and_lifts_the_file_size_cap(self):
        base = cloud_files()["osborn-brain.service"]
        for line in ("PrivateNetwork=yes", "NoNewPrivileges=yes", "ProtectSystem=strict", "ReadWritePaths=/var/lib/osborn-brain",
                     "InaccessiblePaths=-/var/lib/docker -/run/docker.sock", "LimitFSIZE=4G"):
            self.assertIn(f"\n{line}\n", base)
        self.assertNotIn("LimitFSIZE=16M", base)
        resources = cloud_files()["osborn-brain.service.d/40-resources.conf"]
        for line in ("CPUQuota=60%", "MemoryMax=2G", "MemorySwapMax=0"):
            self.assertIn(line, resources)

    def test_refuses_foreign_release_dirs_and_bad_uids(self):
        for bad in ("/tmp/release-x", "/opt/osborn-brain/release-x y", "/opt/osborn-brain/other"):
            with self.subTest(bad=bad), self.assertRaisesRegex(ir.InstallError, "invalid_release_dir"):
                ir.render_units(cloud_files(), 996, bad)
        with self.assertRaisesRegex(ir.InstallError, "invalid_uid"):
            ir.render_units(cloud_files(), 0, RELEASE)

    def test_reads_the_release_dir_back_from_the_dropin(self):
        rendered = ir.render_units(cloud_files(), 996, RELEASE)
        self.assertEqual(ir.release_dir_from_dropin(rendered["osborn-brain.service.d/30-deepseek.conf"]), RELEASE)
        with self.assertRaisesRegex(ir.InstallError, "dropin_execstart"):
            ir.release_dir_from_dropin("[Service]\nExecStart=\n")

    def test_drift_lists_only_changed_files(self):
        rendered = ir.render_units(cloud_files(), 996, RELEASE)
        live = dict(rendered)
        self.assertEqual(ir.drift(rendered, live), [])
        live["osborn-brain.service"] = live["osborn-brain.service"].replace("LimitFSIZE=4G", "LimitFSIZE=16M")
        live["osborn-brain.service.d/50-pa-machine.conf"] = None
        self.assertEqual(ir.drift(rendered, live), ["osborn-brain.service", "osborn-brain.service.d/50-pa-machine.conf"])


class Config(unittest.TestCase):
    def test_only_curator_paths_follow_the_release(self):
        old = config()
        new = ir.plan_config(old, RELEASE)
        self.assertEqual(new["dependencies"]["curator"]["package_root"], f"{RELEASE}/curator")
        self.assertEqual(new["dependencies"]["curator"]["release_manifest"], f"{RELEASE}/curator-release/release.json")
        for key in ("provider", "cloud_machine", "runtime_root", "schema_version"):
            self.assertEqual(new[key], old[key])
        self.assertEqual(old["dependencies"]["curator"]["package_root"], "/opt/osborn-brain/release-old/curator")

    def test_owners_form_follows_the_release_and_refuses_mixed_forms(self):
        old = config()
        old["cloud_machine"] = {"owners": [{"user": "00000000-0000-4000-8000-00000000000a", "max_jobs": 3}],
                                "producer_commit": "a" * 40}
        self.assertEqual(ir.plan_config(old, RELEASE)["cloud_machine"], old["cloud_machine"])
        old["cloud_machine"]["max_jobs"] = 3
        with self.assertRaisesRegex(ir.InstallError, "config_owners_mixed"):
            ir.plan_config(old, RELEASE)

    def test_refuses_configs_that_are_not_the_cloud_worker(self):
        cases = {
            "config_provider": lambda c: c.pop("provider"),
            "config_ima_inbox": lambda c: c.update(ima_inbox={"root": "/x"}),
            "config_cloud_machine": lambda c: c.pop("cloud_machine"),
            "config_runtime_root": lambda c: c.update(runtime_root="/tmp/x"),
        }
        for code, mutate in cases.items():
            c = config()
            mutate(c)
            with self.subTest(code=code), self.assertRaisesRegex(ir.InstallError, code):
                ir.plan_config(c, RELEASE)


class Preflight(unittest.TestCase):
    def good(self) -> dict:
        return {
            "systemd_version_ok": True, "brain_active": True, "private_network": "yes", "memory_max": "2147483648",
            "cpu_quota": "600ms", "loop_backed": True, "daemon_reload_clean": True, "config_private": True, "paused": True,
            "users_distinct": True, "logrotate_available": True, "release_parent_safe": True,
            "root_free_bytes": 34 * 10**9, "root_inode_use": 0.10,
            "brain_volume_use": 0.11, "mem_available_bytes": 5 * 1024**3, "largest_state_file_bytes": 4 * 1024**2,
        }

    def test_healthy_host_passes(self):
        self.assertEqual(ir.preflight_errors(self.good()), [])

    def test_m0_thresholds_and_pause_refuse(self):
        cases = {
            "preflight_paused": {"paused": False},
            "preflight_private_network": {"private_network": "no"},
            "threshold_root_free": {"root_free_bytes": 19 * 10**9},
            "threshold_root_inodes": {"root_inode_use": 0.51},
            "threshold_brain_volume": {"brain_volume_use": 0.81},
            "threshold_memory": {"mem_available_bytes": 2 * 1024**3},
            "state_file_over_limit": {"largest_state_file_bytes": ir.FILE_SIZE_LIMIT},
        }
        for code, patch in cases.items():
            with self.subTest(code=code):
                self.assertIn(code, ir.preflight_errors({**self.good(), **patch}))

    def test_missing_observations_refuse(self):
        self.assertIn("preflight_brain_active", ir.preflight_errors({}))
        self.assertIn("threshold_root_free", ir.preflight_errors({}))


class Sqlite(unittest.TestCase):
    def test_fingerprint_detects_row_changes_and_pause_reads_control(self):
        with tempfile.TemporaryDirectory() as d:
            db_path = pathlib.Path(d) / "brain.sqlite"
            db = sqlite3.connect(db_path)
            db.execute("create table control (singleton integer primary key, pause_intent integer)")
            db.execute("insert into control values (1, 1)")
            db.commit()
            first = ir.fingerprint(db_path)
            self.assertTrue(ir.paused(db_path))
            db.execute("update control set pause_intent = 0")
            db.commit()
            db.close()
            self.assertNotEqual(ir.fingerprint(db_path), first)
            self.assertFalse(ir.paused(db_path))


class Archive(unittest.TestCase):
    def test_load_archive_checks_hash_and_reads_cloud_files(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for m in valid_members():
                if m.isdir():
                    tf.addfile(m)
                else:
                    body = (HERE / m.name.removeprefix("cloud/")).read_bytes() if m.name.startswith("cloud/") else b"{}"
                    m.size = len(body)
                    tf.addfile(m, io.BytesIO(body))
        data = buf.getvalue()
        with tempfile.TemporaryDirectory() as d:
            path = pathlib.Path(d) / "brain.tar.gz"
            path.write_bytes(data)
            import hashlib

            _, members, cloud = ir.load_archive(path, hashlib.sha256(data).hexdigest())
            self.assertEqual(cloud["osborn-brain.logrotate"], (HERE / "osborn-brain.logrotate").read_text())
            self.assertEqual(len(members), len(valid_members()))
            with self.assertRaisesRegex(ir.InstallError, "archive_sha256"):
                ir.load_archive(path, "0" * 64)


class Reuse(unittest.TestCase):
    def test_reuses_only_a_frozen_directory_owned_by_the_brain_user(self):
        import os

        uid = os.getuid()
        with tempfile.TemporaryDirectory() as d:
            target = pathlib.Path(d) / "release-ci-a-aaaaaaaaaaaa"
            self.assertFalse(ir.reusable_release(target, uid))
            target.mkdir(mode=0o500)
            self.assertTrue(ir.reusable_release(target, uid))
            with self.assertRaisesRegex(ir.InstallError, "release_dir_foreign"):
                ir.reusable_release(target, uid + 1)
            target.chmod(0o700)
            with self.assertRaisesRegex(ir.InstallError, "release_dir_writable"):
                ir.reusable_release(target, uid)
            target.chmod(0o500)
            link = pathlib.Path(d) / "release-ci-b-bbbbbbbbbbbb"
            link.symlink_to(target)
            with self.assertRaisesRegex(ir.InstallError, "release_dir_foreign"):
                ir.reusable_release(link, uid)
            target.chmod(0o700)


class Scratch(unittest.TestCase):
    def test_scratch_is_removed_on_success_and_failure(self):
        import os

        with tempfile.TemporaryDirectory() as d:
            base = pathlib.Path(d)
            with ir.scratch(base, os.getuid(), os.getgid()) as work:
                (work / "brain.sqlite").write_bytes(b"x" * 1024)
                kept = work
            self.assertFalse(kept.exists())
            with self.assertRaises(RuntimeError), ir.scratch(base, os.getuid(), os.getgid()) as work:
                (work / "nested").mkdir()
                (work / "nested" / "copy.sqlite").write_bytes(b"x")
                failed = work
                raise RuntimeError("boom")
            self.assertFalse(failed.exists())
            self.assertEqual(list(base.iterdir()), [])


class Headroom(unittest.TestCase):
    def test_room_for_a_backup_and_a_compatibility_copy_before_stopping(self):
        db = 2 * 1024**3
        self.assertTrue(ir.enough_headroom(free=2 * db + ir.HEADROOM_MARGIN_BYTES, database=db))
        self.assertFalse(ir.enough_headroom(free=2 * db + ir.HEADROOM_MARGIN_BYTES - 1, database=db))
        self.assertFalse(ir.enough_headroom(free=5 * 1024**3 - 1, database=db + 512 * 1024**2))


class StreamingFingerprint(unittest.TestCase):
    def test_fingerprint_is_stable_order_aware_and_does_not_fetch_all(self):
        with tempfile.TemporaryDirectory() as d:
            db_path = pathlib.Path(d) / "brain.sqlite"
            db = sqlite3.connect(db_path)
            db.execute("create table t (id integer primary key, v text)")
            db.executemany("insert into t values (?, ?)", [(i, f"row-{i}") for i in range(5000)])
            db.commit()
            db.close()
            self.assertEqual(ir.fingerprint(db_path), ir.fingerprint(db_path))
            source = (HERE / "install_release.py").read_text()
            start = source.index("def fingerprint(")
            body = source[start:source.index("\ndef ", start + 1)]
            self.assertNotIn("fetchall", body)
            self.assertNotIn("sorted(", body)


class Lock(unittest.TestCase):
    def test_only_one_installer_holds_the_deployment_lock(self):
        with tempfile.TemporaryDirectory() as d:
            path = pathlib.Path(d) / "install.lock"
            with ir.deployment_lock(path):
                with self.assertRaisesRegex(ir.InstallError, "installer_already_running"), ir.deployment_lock(path):
                    pass
            with ir.deployment_lock(path):
                pass


class Restore(unittest.TestCase):
    def test_streaming_restore_preserves_bytes_mode_and_refuses_to_overwrite(self):
        import os

        with tempfile.TemporaryDirectory() as d:
            src, dst = pathlib.Path(d) / "backup.sqlite", pathlib.Path(d) / "brain.sqlite"
            src.write_bytes(bytes(range(256)) * 5000)
            ir.restore_copy(src, dst, os.getuid(), os.getgid())
            self.assertEqual(dst.read_bytes(), src.read_bytes())
            self.assertEqual(dst.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                ir.restore_copy(src, dst, os.getuid(), os.getgid())
            source = (HERE / "install_release.py").read_text()
            start = source.index("def restore_copy(")
            body = source[start:source.index("\ndef ", start + 1)]
            self.assertNotIn("read_bytes", body)


class CommandFailure(unittest.TestCase):
    def test_a_failing_command_becomes_a_refusal_with_its_stderr(self):
        with self.assertRaises(ir.InstallError) as caught:
            ir.run("sh", "-c", "echo out; echo boom-detail >&2; exit 3")
        self.assertEqual(caught.exception.args[0], "command_failed:sh")
        self.assertIn("boom-detail", caught.exception.detail)


class Ancestors(unittest.TestCase):
    def test_writable_ancestors_are_refused_except_sticky_root_directories(self):
        import stat as st

        self.assertTrue(ir.ancestor_safe(st.S_IFDIR | 0o755, 0))
        self.assertFalse(ir.ancestor_safe(st.S_IFDIR | 0o777, 0))
        self.assertFalse(ir.ancestor_safe(st.S_IFDIR | 0o775, 1000))
        self.assertTrue(ir.ancestor_safe(st.S_IFDIR | 0o1777, 0))
        self.assertFalse(ir.ancestor_safe(st.S_IFDIR | 0o1777, 1000))

    def test_preflight_names_an_unsafe_release_parent(self):
        good = Preflight().good()
        self.assertIn("preflight_release_parent_safe", ir.preflight_errors({**good, "release_parent_safe": False}))


class Sidecars(unittest.TestCase):
    def test_sidecars_are_returned_to_the_brain_user_before_any_restart(self):
        import os

        with tempfile.TemporaryDirectory() as d:
            state = pathlib.Path(d)
            (state / "brain.sqlite-wal").write_bytes(b"")
            (state / "brain.sqlite-wal").chmod(0o644)
            ir.normalize_sidecars(state, os.getuid(), os.getgid())
            self.assertEqual((state / "brain.sqlite-wal").stat().st_mode & 0o777, 0o600)
            self.assertFalse((state / "brain.sqlite-shm").exists())
        source = (HERE / "install_release.py").read_text()
        for function in ("def switch(", "def rollback("):
            start = source.index(function)
            ends = [i for i in (source.find("\ndef ", start + 1), source.find("\nif __name__", start + 1)) if i != -1]
            body = source[start:min(ends)]
            with self.subTest(function=function):
                self.assertIn("normalize_sidecars(", body)
                self.assertLess(body.index("normalize_sidecars("), body.index('"systemctl", "start"'))


class Identifiers(unittest.TestCase):
    def test_label_and_release_id(self):
        ir.check_label("m2-2026-09")
        ir.check_release_id("a" * 64)
        for bad in ("", "-x", "UPPER", "a" * 33, "a b"):
            with self.subTest(bad=bad), self.assertRaisesRegex(ir.InstallError, "invalid_label"):
                ir.check_label(bad)
        with self.assertRaisesRegex(ir.InstallError, "invalid_release_id"):
            ir.check_release_id("A" * 64)


if __name__ == "__main__":
    unittest.main()
