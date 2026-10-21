"""Unit tests for bootstrap_host.py: bundle rules, real openssl sealing, and the check/plan/apply
engine against a fake host on a temporary root (no root, no systemd, no live host)."""

import hashlib
import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import time
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("bootstrap_host", HERE / "bootstrap_host.py")
bh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bh)
ir = bh.ir
bh.KEY_BITS = 1024  # test-only speed: bun runs this discovery inside a 5 s test; CI's drill uses 4096

OPENSSL = shutil.which("openssl")
RELEASE_ID = "ab" * 32
LABEL = "first"
RELEASE = f"/opt/osborn-brain/release-{LABEL}-{RELEASE_ID[:12]}"
DEEPSEEK_KEY = "sk-synthetic-unit-test-key-0123456789"
PA_KEY = "pa_synthetic_unit_test_key_0123456789abcdef"
CERT = "-----BEGIN CERTIFICATE-----\nMIIBsynthetic\n-----END CERTIFICATE-----\n"


def budget(**overrides) -> dict:
    value = {"id": "unit-budget", "model": "deepseek-flash", "limit_micro_cny": 1_000_000,
             "input_micro_cny_per_million": 2_000_000, "output_micro_cny_per_million": 8_000_000,
             "input_token_ceiling": 1_000_000, "tariff_version": "unit", "tariff_source": "https://example.invalid/t"}
    value.update(overrides)
    return value


def bundle(**overrides) -> dict:
    value = {
        "schema": bh.SECRETS_SCHEMA,
        "deepseek": {"provider": "deepseek", "api_type": "standard", "api_key": DEEPSEEK_KEY},
        "pa_machine": {"provider": "pa-machine", "api_type": "worker", "api_key": PA_KEY},
        "backup_recipient_cert": CERT,
        "console_public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyMaterial0123456789abcdefghij",
        "provider_model": "deepseek-flash",
        "cloud_machine": {"owner": "00000000-0000-4000-8000-00000000000a", "producer_commit": "a" * 40,
                          "max_jobs": 3, "budget": budget()},
    }
    value.update(overrides)
    return value


class RestoreSession(unittest.TestCase):
    def test_sealed_restores_stay_stopped_until_the_watermark_is_proven(self):
        self.assertTrue(bh.restore_needs_watermark({"cipher": True}, None))
        self.assertTrue(bh.restore_needs_watermark({}, {"cloud_machine": {"sealing": {}}}))
        self.assertFalse(bh.restore_needs_watermark({}, {"cloud_machine": {"owner": "x"}}))
        self.assertFalse(bh.restore_needs_watermark({}, None))

    def test_restore_session_is_private_and_names_the_backup(self):
        import tempfile, pathlib, stat
        with tempfile.TemporaryDirectory() as t:
            target = pathlib.Path(t) / "restore-session.json"
            from unittest import mock
            with mock.patch.object(bh.pwd, "getpwnam", return_value=mock.Mock(pw_uid=os.getuid(), pw_gid=os.getgid())), \
                    mock.patch.object(bh.os, "chown"):
                bh.write_restore_session("backup-22222222-2222-4222-8222-222222222222", target)
            body = json.loads(target.read_text())
            self.assertEqual(sorted(body), ["backup_id", "restored_at"])
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

    def test_key_material_directories_sit_outside_the_state_tree(self):
        self.assertIn("intake", bh.STATE_LEAVES)
        self.assertEqual(str(bh.RESTORE_SESSION), str(bh.DATA / "control/restore-session.json"))


class BundleRules(unittest.TestCase):
    def test_valid_bundle_passes(self):
        self.assertEqual(bh.validate_bundle(bundle())["provider_model"], "deepseek-flash")

    def test_every_missing_field_fails_closed_by_name(self):
        for field in bh.BUNDLE_FIELDS:
            value = bundle()
            del value[field]
            with self.assertRaises(bh.BootstrapError) as caught:
                bh.validate_bundle(value)
            self.assertEqual(caught.exception.args[0], f"secret_missing:{field}")

    def test_unknown_fields_and_schema_are_refused(self):
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.validate_bundle(bundle(extra="x"))
        self.assertEqual(caught.exception.args[0], "secret_unexpected:extra")
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.validate_bundle(bundle(schema="other/1"))
        self.assertEqual(caught.exception.args[0], "secret_schema")

    def test_credential_formats_match_the_egress_relay(self):
        bad = {
            "deepseek": {"provider": "deepseek", "api_type": "standard", "api_key": "short"},
            "pa_machine": {"provider": "deepseek", "api_type": "standard", "api_key": PA_KEY},
            "backup_recipient_cert": "not a pem",
            "console_public_key": 'command="x" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample',
            "provider_model": "gpt",
            "cloud_machine": {"owner": "nope", "producer_commit": "a" * 40, "max_jobs": 3},
        }
        for field, value in bad.items():
            with self.assertRaises(bh.BootstrapError) as caught:
                bh.validate_bundle(bundle(**{field: value}))
            self.assertEqual(caught.exception.args[0], f"secret_invalid:{field}", field)

    def test_budget_rules_are_configure_machine_rules(self):
        machine = bundle()["cloud_machine"]
        machine["budget"] = budget(tariff_source="http://insecure")
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.validate_bundle(bundle(cloud_machine=machine))
        self.assertEqual(caught.exception.args[0], "secret_invalid:cloud_machine")
        machine["budget"] = budget(model="deepseek-v4-pro")
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.validate_bundle(bundle(cloud_machine=machine))
        self.assertEqual(caught.exception.args[0], "secret_invalid:cloud_machine")

    def test_owners_form_is_validated_with_configure_machine_rules(self):
        def owner(user, ident, **over):
            b = budget(id=ident, **over)
            b["per_article_bound_micro_cny"] = bh.cm.article_bound(b)
            return {"user": user, "max_jobs": 3, "budget": b}
        A, B = "00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"
        good = {"owners": [owner(A, "a"), owner(B, "b")], "producer_commit": "a" * 40}
        self.assertEqual(bh.validate_bundle(bundle(cloud_machine=good))["cloud_machine"], good)
        legacy_mixed = {**good, "owner": A}
        reused_budget = {"owners": [owner(A, "a"), owner(B, "a")], "producer_commit": "a" * 40}
        duplicate_user = {"owners": [owner(A, "a"), owner(A, "b")], "producer_commit": "a" * 40}
        no_budget = {"owners": [{"user": A, "max_jobs": 3}], "producer_commit": "a" * 40}
        wrong_bound = {"owners": [{**owner(A, "a"), "budget": {**owner(A, "a")["budget"], "per_article_bound_micro_cny": 7}}],
                       "producer_commit": "a" * 40}
        wrong_model = {"owners": [owner(A, "a", model="deepseek-v4-pro")], "producer_commit": "a" * 40}
        for name, machine in (("mixed", legacy_mixed), ("reused budget id", reused_budget), ("duplicate user", duplicate_user),
                              ("no budget", no_budget), ("wrong bound", wrong_bound), ("wrong model", wrong_model)):
            with self.subTest(name), self.assertRaises(bh.BootstrapError) as caught:
                bh.validate_bundle(bundle(cloud_machine=machine))
            self.assertEqual(caught.exception.args[0], "secret_invalid:cloud_machine")

    def test_runtime_problems_reject_inconsistent_owners(self):
        A = "00000000-0000-4000-8000-00000000000a"
        b = budget(id="a")
        b["per_article_bound_micro_cny"] = bh.cm.article_bound(b)
        config = {"runtime_root": str(bh.STATE), "provider": {"kind": "deepseek-api", "transport": "unix-egress",
                                                              "model": "deepseek-flash"},
                  "cloud_machine": {"owners": [{"user": A, "max_jobs": 3, "budget": b}], "producer_commit": "a" * 40},
                  "source_roots": ["/x"], "dependencies": {}}
        self.assertNotIn("config_owners", bh.runtime_problems(config, None, None))
        config["cloud_machine"]["owner"] = A
        self.assertIn("config_owners", bh.runtime_problems(config, None, None))

    def test_the_production_credential_shape_is_accepted(self):
        # Live /etc/osborn-brain/deepseek.json carries platform and saved_at as well (synthetic values here).
        live = {"provider": "deepseek", "platform": "deepseek", "api_type": "standard",
                "api_key": DEEPSEEK_KEY, "saved_at": "2026-09-23T10:00:00Z"}
        self.assertEqual(bh.validate_bundle(bundle(deepseek=live))["deepseek"], live)
        self.assertTrue(bh.egress_credential_ok("deepseek", json.dumps(live).encode()))
        self.assertFalse(bh.egress_credential_ok("deepseek", json.dumps({**live, "api_type": "other"}).encode()))
        self.assertFalse(bh.egress_credential_ok("pa-machine", json.dumps(live).encode()))
        self.assertTrue(bh.egress_credential_ok("pa-machine", json.dumps(bundle()["pa_machine"]).encode()))
        self.assertFalse(bh.egress_credential_ok("deepseek", b'{"provider":"deepseek","provider":"x"}'))

    def test_duplicate_json_keys_are_refused(self):
        raw = json.dumps(bundle())[:-1] + ', "provider_model": "deepseek-flash"}'
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.parse_bundle(raw.encode())
        self.assertEqual(caught.exception.args[0], "secret_bundle_invalid")

    def test_bun_pin_follows_package_json(self):
        manager = json.loads((HERE.parent.parent / "package.json").read_text())["packageManager"]
        self.assertEqual(manager, f"bun@{bh.BUN_VERSION}")


@unittest.skipUnless(OPENSSL, "openssl required")
class Sealing(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)

    def test_keygen_seal_open_round_trip_with_oaep(self):
        info = bh.keygen(self.tmp / "once")
        self.assertEqual((self.tmp / "once").stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.tmp / "once/key.pem").stat().st_mode & 0o777, 0o600)
        self.assertEqual(info["cert_sha256"], hashlib.sha256((self.tmp / "once/cert.pem").read_bytes()).hexdigest())
        sealed = bh.seal(self.tmp / "once/cert.pem", b'{"x": 1}')
        printed = subprocess.run(["openssl", "cms", "-cmsout", "-print", "-inform", "DER"], input=sealed,
                                 capture_output=True).stdout.decode()
        self.assertIn("rsaesOaep", printed)
        self.assertEqual(bh.open_sealed(sealed, self.tmp / "once"), b'{"x": 1}')

    def test_keygen_refuses_an_existing_directory(self):
        (self.tmp / "once").mkdir()
        with self.assertRaises(bh.BootstrapError):
            bh.keygen(self.tmp / "once")

    def test_tampered_or_foreign_ciphertext_is_refused(self):
        bh.keygen(self.tmp / "a")
        bh.keygen(self.tmp / "b")
        sealed = bytearray(bh.seal(self.tmp / "a/cert.pem", b"secret"))
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.open_sealed(bytes(sealed), self.tmp / "b")
        self.assertEqual(caught.exception.args[0], "decrypt_failed")
        with self.assertRaises(bh.BootstrapError):
            bh.open_sealed(bytes(sealed[:-16]), self.tmp / "a")

    def _export(self, plaintext: bytes) -> tuple[pathlib.Path, pathlib.Path, pathlib.Path]:
        owner = self.tmp / "owner"
        bh.keygen(owner)
        cipher = subprocess.run(["openssl", "cms", "-encrypt", "-binary", "-aes256", "-outform", "DER",
                                 str(owner / "cert.pem")], input=plaintext, capture_output=True, check=True).stdout
        export = self.tmp / "brain-20261008T033000Z-0123abcd.cms"
        export.write_bytes(cipher)
        meta = {"backup_id": "backup-01234567-89ab-4cde-8f01-23456789abcd", "format": bh.bp.FORMAT,
                "cipher_bytes": len(cipher), "plaintext_bytes": len(plaintext),
                "cipher_sha256": hashlib.sha256(cipher).hexdigest(),
                "plaintext_sha256": hashlib.sha256(plaintext).hexdigest(),
                "recipient_sha256": "0" * 64, "captured_at": "2026-10-08T03:30:00Z"}
        export.with_suffix(".json").write_text(json.dumps(meta))
        return export, owner / "key.pem", owner / "cert.pem"

    def test_reseal_binds_the_identical_plaintext_to_the_host_key(self):
        export, key, cert = self._export(b"backup plaintext")
        bh.keygen(self.tmp / "host")
        resealed = bh.reseal_backup(export, key, cert, self.tmp / "host/cert.pem")
        self.assertNotIn(b"backup plaintext", resealed)
        plaintext = bh.open_sealed(resealed, self.tmp / "host")
        meta = json.loads(export.with_suffix(".json").read_text())
        bh.check_plaintext(plaintext, meta)
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.check_plaintext(plaintext + b"x", meta)
        self.assertEqual(caught.exception.args[0], "plaintext_sha256")

    def test_reseal_refuses_an_export_that_does_not_match_its_sidecar(self):
        export, key, cert = self._export(b"backup plaintext")
        bh.keygen(self.tmp / "host")
        export.write_bytes(export.read_bytes() + b"\0")
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.reseal_backup(export, key, cert, self.tmp / "host/cert.pem")
        self.assertEqual(caught.exception.args[0], "cipher_sha256")


class FakeHost:
    """In-memory users, units and mount; files live under the temporary layout root."""

    def __init__(self, root: pathlib.Path):
        self.root = root
        self.uid, self.gid = os.getuid(), os.getgid()
        self.users = {"root": {"uid": self.uid, "gid": self.gid, "shell": "/bin/bash", "password": "*"}}
        self.enabled, self.active, self.stale = set(), set(), set()
        self.mounted = False
        self.calls = []
        self.healthy = True
        self.started_at = {}

    def restart_pending(self, unit, paths):
        if unit not in self.active:
            return False
        since = self.started_at.get(unit, 0)
        return any(p.exists() and p.stat().st_mtime > since for p in paths)

    def user(self, name):
        return self.users.get(name)

    def list_users(self):
        return sorted(self.users)

    def is_system_uid(self, uid):
        return True  # the test runner's own uid stands in for system accounts

    def add_user(self, name):
        self.calls.append(("useradd", name))
        self.users[name] = {"uid": self.uid, "gid": self.gid, "shell": "/usr/sbin/nologin", "password": "!"}

    def set_password_star(self, name):
        self.calls.append(("usermod-p", name))
        self.users[name]["password"] = "*"

    def set_shell(self, name, shell):
        self.users[name]["shell"] = shell

    def unit_state(self, unit):
        return ("enabled" if unit in self.enabled else "disabled", "active" if unit in self.active else "inactive")

    def need_reload(self, unit):
        return unit in self.stale

    def daemon_reload(self):
        self.calls.append(("daemon-reload",))
        self.stale.clear()

    def enable(self, unit):
        self.calls.append(("enable", unit))
        self.enabled.add(unit)

    def start(self, unit):
        self.calls.append(("start", unit))
        self.active.add(unit)
        self.started_at[unit] = time.time()
        if unit == bh.MOUNT_UNIT:
            self.mounted = True

    def mount_info(self, where):
        if not self.mounted:
            return None
        return {"source": "/dev/loop7", "fstype": "ext4", "backfile": str(ir.BASE / "data.img")}

    def make_image(self, path, size):
        self.calls.append(("make_image", size))
        path.write_bytes(b"\0" * 16)
        os.chmod(path, 0o600)

    def sshd_present(self):
        return True

    sshd_error = None

    def sshd_test(self):
        return self.sshd_error

    overridden = False

    def sshd_effective(self, user):
        dropin = self.root / bh.SSHD_DROPIN.lstrip("/")
        return set(bh.SSHD_EXPECTED) if dropin.is_file() and not self.overridden else {"allowtcpforwarding yes"}

    reload_error = False

    def reload_ssh(self):
        self.calls.append(("reload-ssh",))
        if self.reload_error:
            raise bh.BootstrapError("ssh_reload_failed")

    def cert_ok(self, pem):
        return pem.startswith(b"-----BEGIN CERTIFICATE-----")

    claude_version = "2.1.261"

    def tool_version(self, path, kind):
        return {"bun": bh.BUN_VERSION, "claude": self.claude_version}[kind]

    def python(self):
        return "/usr/bin/python3.12", "3.12.3"

    def load_archive(self, archive, sha256):
        cloud = {name: (HERE / name).read_text() for name in ir.CLOUD_FILES}
        return b"", [], cloud

    def stage_release(self, data, members, target, uid, gid):
        self.calls.append(("stage", str(target)))
        (target / "config").mkdir(parents=True)
        (target / "config/local-curator-package.json").write_text(
            json.dumps({"version": "0.8.0-osborn.2", "release_digest": "sha256:" + "1" * 64}))
        os.chmod(target, 0o500)

    def wait_healthy(self):
        return self.healthy

    staged_id = RELEASE_ID

    def verify_release(self, release, release_id, uid, gid):
        self.calls.append(("verify_release", release_id))
        if release_id != self.staged_id:
            raise ir.InstallError("release_not_verified")


class Engine(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(self._cleanup)
        self.host = FakeHost(self.root)
        self.ctx = bh.Context(layout=bh.Layout(self.root), host=self.host, cloud=bh.repo_cloud_files())
        for skeleton in ("etc/logrotate.d", "etc/ssh", "etc/systemd/system", "var/backups", "var/lib"):
            (self.root / skeleton).mkdir(parents=True)  # present on every Ubuntu host
        self.binaries = self.root.parent / f"{self.root.name}-bin"
        self.binaries.mkdir()
        for name in ("bun", "claude"):
            (self.binaries / name).write_text(f"#!/bin/sh\necho {name}\n")

    def _cleanup(self):
        for dirpath, dirnames, _ in os.walk(self.root):
            for d in dirnames:
                os.chmod(os.path.join(dirpath, d), 0o700)
        shutil.rmtree(self.root)
        shutil.rmtree(self.binaries, ignore_errors=True)

    def inputs(self, **overrides):
        value = dict(bundle=bundle(), archive=bh.Archive(pathlib.Path("/x.tar.gz"), "0" * 64, RELEASE_ID, LABEL),
                     bun=self.binaries / "bun", claude=self.binaries / "claude", data_size="3G", with_backup_timer=False)
        value.update(overrides)
        return bh.Inputs(**value)

    def path(self, logical: str) -> pathlib.Path:
        return self.root / logical.lstrip("/")

    def tree(self) -> list:
        return sorted(str(p.relative_to(self.root)) for p in self.root.rglob("*"))

    def test_fresh_host_reports_drift_and_apply_refuses_without_secrets(self):
        report = bh.check(self.ctx, with_backup_timer=False)
        self.assertEqual(report["status"], "drift")
        missing = {item.get("name") or item.get("path") or item.get("unit") for item in report["missing"]}
        for expected in ("osborn-brain", "brain-console", "/etc/osborn-brain/deepseek.json",
                         "/etc/systemd/system/osborn-brain.service", bh.MOUNT_UNIT):
            self.assertIn(expected, missing)
        before = self.tree()
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs(bundle=None))
        self.assertIn("secret_missing:deepseek", caught.exception.args[0])
        self.assertIn("secret_missing:cloud_machine", caught.exception.args[0])
        self.assertEqual(self.tree(), before, "a refused apply changed nothing")
        self.assertEqual(self.host.calls, [])

    def test_apply_refuses_missing_inputs_together(self):
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs(archive=None, bun=None, data_size=None))
        for code in ("release_required", "bun_missing", "data_size_required"):
            self.assertIn(code, caught.exception.args[0])

    def test_dry_run_plans_everything_and_changes_nothing(self):
        before = self.tree()
        plan = bh.plan(self.ctx, self.inputs())
        self.assertEqual(plan["status"], "plan")
        kinds = {a["action"] for a in plan["actions"]}
        for kind in ("create_user", "write", "stage_release", "make_image", "daemon_reload", "start", "enable"):
            self.assertIn(kind, kinds)
        self.assertEqual(self.tree(), before)
        self.assertEqual(self.host.calls, [])
        self.assertNotIn(DEEPSEEK_KEY, json.dumps(plan))

    def test_dry_run_on_a_mounted_volume_before_the_release_is_staged(self):
        self.host.add_user("osborn-brain")
        self.host.mounted = True
        self.path("/var/lib/osborn-brain").mkdir(parents=True)
        self.host.calls.clear()
        plan = bh.plan(self.ctx, self.inputs())
        writes = {a.get("path") for a in plan["actions"] if a["action"] == "write"}
        self.assertIn("/var/lib/osborn-brain/state/config/runtime.json", writes)
        self.assertIn({"action": "stage_release", "path": RELEASE}, plan["actions"])
        self.assertEqual(self.host.calls, [])

    def test_apply_converges_and_a_second_run_is_a_no_op(self):
        result = bh.apply(self.ctx, self.inputs())
        self.assertEqual(result["status"], "applied")
        self.assertEqual(result["release"], RELEASE)
        report = bh.check(self.ctx, with_backup_timer=False)
        self.assertEqual(report["status"], "no_drift", report)
        self.assertEqual((report["missing"], report["different"], report["extra"]), ([], [], []))
        calls = len(self.host.calls)
        again = bh.apply(self.ctx, self.inputs())
        self.assertEqual((again["status"], again["actions"]), ("unchanged", []))
        self.assertEqual(len(self.host.calls), calls, "the second run made no host call")
        again = bh.apply(self.ctx, self.inputs(bundle=None, archive=None, bun=None, claude=None, data_size=None))
        self.assertEqual(again["status"], "unchanged", "re-running needs neither the bundle nor the archive")

    def test_installed_files_have_the_expected_content_and_modes(self):
        bh.apply(self.ctx, self.inputs())
        egress = self.path("/etc/systemd/system/osborn-brain-egress.service").read_text()
        self.assertIn(f"--worker-uid {self.host.uid}", egress)
        self.assertIn(RELEASE, self.path("/etc/systemd/system/osborn-brain.service.d/30-deepseek.conf").read_text())
        mount = self.path(f"/etc/systemd/system/{bh.MOUNT_UNIT}").read_text()
        self.assertEqual(mount, "[Unit]\nDescription=Brain private bounded data\n[Mount]\nWhat=/opt/osborn-brain/data.img\n"
                                "Where=/var/lib/osborn-brain\nType=ext4\nOptions=loop,nodev,nosuid,noexec,nofail\nTimeoutSec=15\n")
        self.assertEqual(self.path("/etc/systemd/system/osbornbrain.slice").read_text(),
                         (HERE / "osbornbrain.slice").read_text())
        self.assertIn("MemoryMax=2G\n", (HERE / "osbornbrain.slice").read_text())
        for logical, mode in (("/etc/osborn-brain", 0o700), ("/etc/systemd/system/osborn-brain.service.d", 0o700),
                              ("/opt/osborn-brain/bin/bun", 0o555), ("/opt/osborn-brain/bin/claude", 0o555),
                              ("/opt/osborn-brain/egress/deepseek-egress.py", 0o444),
                              ("/var/lib/osborn-brain", 0o700), ("/var/lib/osborn-brain/intake", 0o700)):
            self.assertEqual(self.path(logical).stat().st_mode & 0o7777, mode, logical)
        keys = self.path(bh.AUTHORIZED_KEYS).read_text()
        self.assertTrue(keys.startswith('restrict,port-forwarding,permitopen="127.0.0.1:43127"'))
        self.assertIn(bundle()["console_public_key"], keys)
        secret = self.path("/etc/osborn-brain/deepseek.json")
        self.assertEqual(secret.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(secret.read_text())["api_key"], DEEPSEEK_KEY)
        config = json.loads(self.path("/var/lib/osborn-brain/state/config/runtime.json").read_text())
        self.assertEqual(config["cloud_machine"], bundle()["cloud_machine"])
        self.assertEqual(config["dependencies"]["curator"]["package_root"], f"{RELEASE}/curator")
        self.assertEqual(config["dependencies"]["bun"], {"path": "/opt/osborn-brain/bin/bun", "version": bh.BUN_VERSION})
        self.assertEqual(config["provider"]["model"], "deepseek-flash")
        for log in ("service.stdout.log", "service.stderr.log"):
            self.assertEqual(self.path(f"/var/lib/osborn-brain/state/logs/{log}").stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.host.users["brain-console"]["password"], "*")
        self.assertIn("osborn-brain.service", self.host.active)
        self.assertIn("osborn-brain-console.socket", self.host.enabled)
        self.assertNotIn("osborn-brain-backup.timer", self.host.enabled)
        self.assertFalse(self.path("/etc/systemd/system/osborn-brain-jev-egress.service").exists())

    def test_backup_timer_is_opt_in(self):
        bh.apply(self.ctx, self.inputs())
        self.assertEqual(bh.check(self.ctx, with_backup_timer=True)["status"], "drift")
        result = bh.apply(self.ctx, self.inputs(bundle=None, with_backup_timer=True))
        self.assertEqual(sorted(a["action"] for a in result["actions"]), ["enable", "start"])
        self.assertEqual(bh.check(self.ctx, with_backup_timer=True)["status"], "no_drift")

    def test_create_only_files_survive_later_changes(self):
        bh.apply(self.ctx, self.inputs())
        config_path = self.path("/var/lib/osborn-brain/state/config/runtime.json")
        config = json.loads(config_path.read_text())
        config["cloud_machine"]["max_jobs"] = 99
        config_path.write_text(json.dumps(config))
        self.host.start("osborn-brain.service")  # configure_machine.py restarts Brain after its change
        self.assertEqual(bh.apply(self.ctx, self.inputs())["status"], "unchanged")
        self.assertEqual(json.loads(config_path.read_text())["cloud_machine"]["max_jobs"], 99)
        config["runtime_root"] = "/elsewhere"
        config_path.write_text(json.dumps(config))
        report = bh.check(self.ctx, with_backup_timer=False)
        self.assertEqual(report["different"][0]["path"], "/var/lib/osborn-brain/state/config/runtime.json")
        self.assertIn("config_runtime_root", report["different"][0]["problems"])

    def test_check_validates_the_installed_credential_in_place(self):
        bh.apply(self.ctx, self.inputs())
        live = {"provider": "deepseek", "platform": "deepseek", "api_type": "standard",
                "api_key": DEEPSEEK_KEY, "saved_at": "2026-09-23T10:00:00Z"}
        self.path("/etc/osborn-brain/deepseek.json").write_text(json.dumps(live))
        real = bh.tempfile.TemporaryDirectory
        bh.tempfile.TemporaryDirectory = lambda *a, **k: (_ for _ in ()).throw(AssertionError("check copied a secret"))
        try:
            report = bh.check(self.ctx)
        finally:
            bh.tempfile.TemporaryDirectory = real
        self.assertEqual(report["status"], "no_drift", report)
        self.path("/etc/osborn-brain/deepseek.json").write_text(json.dumps({**live, "api_type": "x"}))
        problems = [d for d in bh.check(self.ctx)["different"] if d.get("path") == "/etc/osborn-brain/deepseek.json"]
        self.assertEqual(problems[0]["problems"], ["credential_invalid"])

    def test_drift_is_classified_without_revealing_secrets(self):
        bh.apply(self.ctx, self.inputs())
        unit = self.path("/etc/systemd/system/osborn-brain-backup.timer")
        unit.write_text(unit.read_text() + "# edited\n")
        os.chmod(self.path("/etc/osborn-brain/deepseek.json"), 0o644)
        self.path("/etc/osborn-brain/typesafe.json").write_text('{"provider":"typesafe","api_key":"zzzzzzzzzzzzzzzzzzzzzzzz"}')
        self.path("/etc/systemd/system/osborn-brain-jev-egress.service").write_text("[Service]\n")
        self.host.users["osborn-brain-jev-egress"] = dict(self.host.users["osborn-brain"])
        self.host.active.discard("osborn-brain-console.socket")
        report = bh.check(self.ctx, with_backup_timer=False)
        text = json.dumps(report)
        self.assertNotIn(DEEPSEEK_KEY, text)
        self.assertNotIn("zzzzzzzz", text)
        different = {(d.get("path") or d.get("unit"), d["field"]) for d in report["different"]}
        self.assertIn(("/etc/systemd/system/osborn-brain-backup.timer", "content"), different)
        self.assertIn(("/etc/osborn-brain/deepseek.json", "mode"), different)
        self.assertIn(("osborn-brain-console.socket", "active"), different)
        extra = {e.get("path") or e.get("name") for e in report["extra"]}
        self.assertEqual(extra, {"/etc/osborn-brain/typesafe.json", "/etc/systemd/system/osborn-brain-jev-egress.service",
                                 "osborn-brain-jev-egress"})
        timer = [d for d in report["different"] if d.get("path", "").endswith(".timer")][0]
        self.assertEqual(len(timer["expected"]), 64)

    def test_apply_repairs_drift_but_never_removes_extras(self):
        bh.apply(self.ctx, self.inputs())
        unit = self.path("/etc/systemd/system/osborn-brain-backup.timer")
        unit.write_text("changed\n")
        os.chmod(self.path("/etc/osborn-brain/deepseek.json"), 0o644)
        extra = self.path("/etc/osborn-brain/typesafe.json")
        extra.write_text("{}")
        result = bh.apply(self.ctx, self.inputs(bundle=None))
        self.assertEqual(result["status"], "applied")
        self.assertIn({"action": "daemon_reload"}, result["actions"])
        self.assertTrue(extra.exists())
        report = bh.check(self.ctx, with_backup_timer=False)
        self.assertEqual((report["missing"], report["different"]), ([], []))

    def test_a_changed_secret_in_the_bundle_is_rotated(self):
        bh.apply(self.ctx, self.inputs())
        rotated = bundle(deepseek={"provider": "deepseek", "api_type": "standard", "api_key": DEEPSEEK_KEY + "2"})
        result = bh.apply(self.ctx, self.inputs(bundle=rotated))
        self.assertEqual(result["actions"], [{"action": "write", "path": "/etc/osborn-brain/deepseek.json", "reason": "content"}])

    def test_a_rejected_sshd_config_is_reverted_so_a_retry_reloads(self):
        self.host.sshd_error = "Bad configuration option"
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs())
        self.assertEqual(caught.exception.args[0], "sshd_config_invalid")
        self.assertFalse(self.path(bh.SSHD_DROPIN).exists(), "the rejected drop-in was removed again")
        self.host.sshd_error = None
        bh.apply(self.ctx, self.inputs())
        self.assertIn(("reload-ssh",), self.host.calls)

    def test_a_rejected_sshd_change_restores_the_previous_drop_in(self):
        bh.apply(self.ctx, self.inputs())
        self.path(bh.SSHD_DROPIN).write_text("# previous\n")
        self.host.sshd_error = "Bad configuration option"
        with self.assertRaises(bh.BootstrapError):
            bh.apply(self.ctx, self.inputs())
        self.assertEqual(self.path(bh.SSHD_DROPIN).read_text(), "# previous\n")

    def test_a_release_that_is_not_the_requested_id_never_starts(self):
        self.host.staged_id = "cd" * 32
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs())
        self.assertEqual(caught.exception.args[0], "release_not_verified")
        self.assertFalse(self.path("/etc/systemd/system/osborn-brain.service.d/30-deepseek.conf").exists())
        self.assertNotIn(("start", "osborn-brain.service"), self.host.calls)
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs())
        self.assertEqual(caught.exception.args[0], "release_not_verified", "a retry verifies the reused directory again")
        self.host.staged_id = RELEASE_ID
        self.assertEqual(bh.apply(self.ctx, self.inputs())["status"], "applied")
        self.assertEqual(bh.apply(self.ctx, self.inputs())["status"], "unchanged")

    def test_a_unit_repaired_under_a_running_service_is_not_reported_as_converged(self):
        bh.apply(self.ctx, self.inputs())
        unit = self.path("/etc/systemd/system/osborn-brain.service.d/40-resources.conf")
        unit.write_text("[Service]\nMemoryMax=8G\n")
        os.utime(unit, (time.time() - 3600, time.time() - 3600))  # the drift predates the running instance
        result = bh.apply(self.ctx, self.inputs(bundle=None))
        self.assertEqual(result["status"], "restart_required")
        self.assertEqual(result["restart_required"], ["osborn-brain.service"])
        report = bh.check(self.ctx)
        self.assertIn({"kind": "unit_state", "unit": "osborn-brain.service", "field": "restart_pending",
                       "expected": "running the installed definition", "actual": "older"}, report["different"])
        again = bh.apply(self.ctx, self.inputs(bundle=None))
        self.assertEqual((again["status"], again["actions"]), ("restart_required", []), "a retry still says so")
        self.host.start("osborn-brain.service")  # the operator restarts it
        self.assertEqual(bh.apply(self.ctx, self.inputs(bundle=None))["status"], "unchanged")
        self.assertEqual(bh.check(self.ctx)["status"], "no_drift")

    def test_replacing_bun_under_a_running_brain_requires_a_restart(self):
        bh.apply(self.ctx, self.inputs())
        time.sleep(0.01)
        (self.binaries / "bun").write_text("#!/bin/sh\necho newer\n")
        result = bh.apply(self.ctx, self.inputs(bundle=None))
        self.assertEqual((result["status"], result["restart_required"]), ("restart_required", ["osborn-brain.service"]))
        self.assertIn({"action": "install_binary", "path": "/opt/osborn-brain/bin/bun", "reason": "content"}, result["actions"])

    def test_a_failed_ssh_reload_is_retried_by_the_next_apply(self):
        self.host.reload_error = True
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs())
        self.assertEqual(caught.exception.args[0], "ssh_reload_failed")
        self.assertFalse(self.path(bh.SSHD_DROPIN).exists())
        self.host.reload_error = False
        self.host.calls.clear()
        bh.apply(self.ctx, self.inputs())
        self.assertIn(("reload-ssh",), self.host.calls)

    def test_recreated_runtime_config_under_a_running_brain_requires_a_restart(self):
        bh.apply(self.ctx, self.inputs())
        time.sleep(0.01)
        self.path("/var/lib/osborn-brain/state/config/runtime.json").unlink()
        result = bh.apply(self.ctx, self.inputs())
        self.assertEqual((result["status"], result["restart_required"]), ("restart_required", ["osborn-brain.service"]))

    def test_an_earlier_sshd_rule_that_overrides_the_drop_in_is_refused(self):
        self.host.overridden = True
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs())
        self.assertEqual(caught.exception.args[0], "sshd_policy_not_effective")
        self.assertFalse(self.path(bh.SSHD_DROPIN).exists())
        self.assertNotIn(("reload-ssh",), self.host.calls)

    def test_a_claude_of_another_version_than_runtime_json_records_is_refused(self):
        bh.apply(self.ctx, self.inputs())
        before = self.path("/opt/osborn-brain/bin/claude").read_bytes()
        self.host.claude_version = "2.2.0"
        (self.binaries / "claude").write_text("#!/bin/sh\necho newer\n")
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs(bundle=None))
        self.assertIn("claude_version_mismatch", caught.exception.errors)
        self.assertEqual(self.path("/opt/osborn-brain/bin/claude").read_bytes(), before)

    def test_unhealthy_brain_fails_the_apply(self):
        self.host.healthy = False
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs())
        self.assertEqual(caught.exception.args[0], "brain_not_healthy")
        with self.assertRaises(bh.BootstrapError) as caught:
            bh.apply(self.ctx, self.inputs())
        self.assertEqual(caught.exception.args[0], "brain_not_healthy", "a retry re-verifies an already active Brain")
        self.host.healthy = True
        self.assertEqual(bh.apply(self.ctx, self.inputs())["status"], "unchanged")

    def test_malformed_runtime_config_is_reported_not_raised(self):
        for value in ({"runtime_root": "/var/lib/osborn-brain/state", "provider": [1], "service": "x", "dependencies": 3},
                      {"runtime_root": "/var/lib/osborn-brain/state", "dependencies": {"bun": [], "claude": 1, "curator": "x"}}):
            problems = bh.runtime_problems(value, RELEASE, 990)
            self.assertIn("config_provider", problems)
            self.assertIn("config_bun", problems)
            self.assertIn("config_curator_release", problems)

    def test_local_console_config_follows_the_runtime_exactly(self):
        self.assertEqual(bh.local_console_problems({"schema_version": 1, "port": 43127, "concurrency": 1}), [])
        for bad in ({"schema_version": 1, "port": 43127, "concurrency": 2},
                    {"schema_version": 1, "port": 43127, "concurrency": 1, "extra": True}, None):
            self.assertEqual(bh.local_console_problems(bad), ["local_console_invalid"])

    def test_a_live_volume_root_at_0755_is_a_known_deviation_not_drift(self):
        bh.apply(self.ctx, self.inputs())
        os.chmod(self.path("/var/lib/osborn-brain"), 0o755)
        report = bh.check(self.ctx)
        self.assertEqual(report["status"], "no_drift", report)
        self.assertEqual(report["info"]["known_deviations"],
                         [{"path": "/var/lib/osborn-brain", "field": "mode", "expected": "0700", "actual": "0755"}])
        self.assertEqual(bh.apply(self.ctx, self.inputs())["status"], "unchanged", "production is never tightened")
        self.assertEqual(self.path("/var/lib/osborn-brain").stat().st_mode & 0o777, 0o755)
        os.chmod(self.path("/var/lib/osborn-brain"), 0o775)
        self.assertEqual(bh.check(self.ctx)["status"], "drift", "only the known value is tolerated")

    def test_source_roots_follow_the_installed_runtime_config(self):
        bh.apply(self.ctx, self.inputs())
        config_path = self.path("/var/lib/osborn-brain/state/config/runtime.json")
        config = json.loads(config_path.read_text())
        self.assertEqual(config["source_roots"], ["/var/lib/osborn-brain/intake"])
        # A host whose config names another intake directory does not need /var/lib/osborn-brain/intake.
        other = self.path("/var/lib/osborn-brain/inbox")
        other.mkdir(mode=0o700)
        config["source_roots"] = ["/var/lib/osborn-brain/inbox"]
        config_path.write_text(json.dumps(config))
        self.host.start("osborn-brain.service")
        os.rmdir(self.path("/var/lib/osborn-brain/intake"))
        report = bh.check(self.ctx)
        self.assertEqual(report["status"], "no_drift", report)
        os.rmdir(other)
        report = bh.check(self.ctx)
        self.assertIn({"kind": "dir", "path": "/var/lib/osborn-brain/inbox"}, report["missing"])
        config["source_roots"] = ["/var/lib/osborn-brain/a", "/var/lib/osborn-brain/b"]
        self.assertIn("config_source_roots", bh.runtime_problems(config, RELEASE, None))

    def test_a_source_root_off_the_brain_volume_is_never_touched(self):
        bh.apply(self.ctx, self.inputs())
        config_path = self.path("/var/lib/osborn-brain/state/config/runtime.json")
        config = json.loads(config_path.read_text())
        target = self.path("/etc/ssh")
        before = target.stat().st_mode & 0o7777
        (self.path("/var/lib/osborn-brain") / "link").symlink_to(self.path("/etc"))
        for root in ("/etc/ssh", "/var/lib/osborn-brain/../../../etc/ssh", "/var/lib/osborn-brain/link/ssh"):
            config["source_roots"] = [root]
            config_path.write_text(json.dumps(config))
            self.host.start("osborn-brain.service")
            with self.assertRaises(bh.BootstrapError) as caught:
                bh.apply(self.ctx, self.inputs(bundle=None))
            self.assertEqual(caught.exception.args[0], "source_root_outside_volume", root)
            self.assertEqual(target.stat().st_mode & 0o7777, before, root)
            different = [d for d in bh.check(self.ctx)["different"] if d.get("field") == "location"]
            self.assertEqual(different, [{"kind": "dir", "path": root, "field": "location",
                                          "expected": "a directory on the Brain volume", "actual": "outside"}])

    def test_runtime_problems(self):
        good = bh.runtime_config(bundle()["cloud_machine"], "deepseek-flash", RELEASE, 990, ("/usr/bin/python3.12", "3.12.3"),
                                 bh.BUN_VERSION, "2.1.261", {"version": "v", "release_digest": "d"})
        self.assertEqual(bh.runtime_problems(good, RELEASE, 990), [])
        self.assertEqual(bh.runtime_problems(good, "/opt/osborn-brain/release-other-000000000000", 990), ["config_curator_release"])
        self.assertEqual(bh.runtime_problems(good, RELEASE, 991), ["config_service_uid"])
        self.assertEqual(bh.runtime_problems({"x": 1}, RELEASE, 990)[0], "config_runtime_root")


class StateSwap(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.state, self.restored, self.aside = self.tmp / "state", self.tmp / "restored", self.tmp / "aside"
        for root, tag in ((self.state, "old"), (self.restored, "new")):
            (root / "config").mkdir(parents=True)
            (root / "sources").mkdir()
            (root / "sources/a.md").write_text(tag)
            (root / "brain.sqlite").write_text(tag)
            (root / "config/local-console.json").write_text(tag)
        (self.state / "brain.sqlite-wal").write_text("old-wal")
        (self.state / "logs").mkdir()
        (self.restored / "manifest.json").write_text("{}")

    def test_swap_in_and_back(self):
        moved = bh.swap_in(self.state, self.restored, self.aside)
        self.assertEqual((self.state / "brain.sqlite").read_text(), "new")
        self.assertEqual((self.state / "sources/a.md").read_text(), "new")
        self.assertEqual((self.state / "config/local-console.json").read_text(), "new")
        self.assertFalse((self.state / "brain.sqlite-wal").exists())
        self.assertFalse((self.state / "manifest.json").exists())
        self.assertTrue((self.state / "logs").is_dir())
        self.assertEqual((self.aside / "brain.sqlite-wal").read_text(), "old-wal")
        bh.swap_back(self.state, self.aside, moved, self.tmp / "failed")
        self.assertEqual((self.state / "brain.sqlite").read_text(), "old")
        self.assertEqual((self.state / "brain.sqlite-wal").read_text(), "old-wal")
        self.assertEqual((self.state / "sources/a.md").read_text(), "old")
        self.assertEqual((self.tmp / "failed/brain.sqlite").read_text(), "new")

    def test_items_the_backup_lacks_stay_but_old_sidecars_always_leave(self):
        (self.restored / "config/local-console.json").unlink()
        (self.restored / "brain.sqlite-wal").write_text("new-wal")
        bh.swap_in(self.state, self.restored, self.aside)
        self.assertEqual((self.state / "config/local-console.json").read_text(), "old")
        self.assertEqual((self.state / "brain.sqlite-wal").read_text(), "new-wal")
        self.assertEqual((self.aside / "brain.sqlite-wal").read_text(), "old-wal")

    def test_a_failure_part_way_through_the_swap_restores_the_old_state(self):
        real, calls = os.rename, []

        def flaky(src, dst):
            calls.append(src)
            if len(calls) == 6:  # after the old data left, while the new data is moving in
                raise OSError("disk went away")
            real(src, dst)
        events = []
        bh.os.rename = flaky
        try:
            result = bh.swap_with_rollback(self.state, self.restored, self.aside, after=lambda: events.append("after"),
                                           stop=lambda: events.append("stop"), start=lambda: events.append("start"))
        finally:
            bh.os.rename = real
        self.assertEqual(result["status"], "rolled_back")
        self.assertEqual(result["trigger"], "OSError")
        self.assertEqual(events, ["stop", "start"], "after() never ran; Brain restarted on the old data")
        self.assertEqual((self.state / "brain.sqlite").read_text(), "old")
        self.assertEqual((self.state / "brain.sqlite-wal").read_text(), "old-wal")
        self.assertEqual((self.state / "sources/a.md").read_text(), "old")
        self.assertEqual((self.state / "config/local-console.json").read_text(), "old")

    def test_old_sidecars_that_never_moved_stay_with_the_old_database(self):
        real, calls = os.rename, []

        def flaky(src, dst):
            calls.append(src)
            if len(calls) == 2:  # the old database left, its WAL has not
                raise OSError("disk went away")
            real(src, dst)
        bh.os.rename = flaky
        try:
            result = bh.swap_with_rollback(self.state, self.restored, self.aside, after=lambda: None,
                                           stop=lambda: None, start=lambda: None)
        finally:
            bh.os.rename = real
        self.assertEqual(result["status"], "rolled_back")
        self.assertEqual((self.state / "brain.sqlite").read_text(), "old")
        self.assertEqual((self.state / "brain.sqlite-wal").read_text(), "old-wal")
        self.assertFalse((self.aside / "failed-restore/brain.sqlite-wal").exists())

    def test_a_failed_check_after_the_swap_rolls_back(self):
        def after():
            raise bh.BootstrapError("brain_not_healthy")
        result = bh.swap_with_rollback(self.state, self.restored, self.aside, after=after, stop=lambda: None, start=lambda: None)
        self.assertEqual((result["status"], result["trigger"]), ("rolled_back", "brain_not_healthy"))
        self.assertEqual((self.state / "brain.sqlite").read_text(), "old")
        self.assertEqual((self.aside / "failed-restore/brain.sqlite").read_text(), "new")

    def test_rollback_directories_are_prepared_before_anything_stops(self):
        bh.prepare_aside(self.aside)
        for sub in ("config", "failed-restore", "failed-restore/config"):
            self.assertTrue((self.aside / sub).is_dir())
        real = os.mkdir
        bh.os.mkdir = lambda *a, **k: (_ for _ in ()).throw(OSError("no space"))
        bh.pathlib.Path.mkdir, saved = (lambda *a, **k: (_ for _ in ()).throw(OSError("no space"))), bh.pathlib.Path.mkdir
        try:
            def after():
                raise bh.BootstrapError("brain_not_healthy")
            result = bh.swap_with_rollback(self.state, self.restored, self.aside, after=after, stop=lambda: None, start=lambda: None)
        finally:
            bh.os.mkdir = real
            bh.pathlib.Path.mkdir = saved
        self.assertEqual(result["status"], "rolled_back", "no directory is created after Brain stopped")
        self.assertEqual((self.state / "brain.sqlite").read_text(), "old")

    def test_a_successful_swap_runs_after_once(self):
        events = []
        result = bh.swap_with_rollback(self.state, self.restored, self.aside, after=lambda: events.append("after"),
                                       stop=lambda: events.append("stop"), start=lambda: events.append("start"))
        self.assertEqual((result["status"], events), ("swapped", ["after"]))
        self.assertEqual((self.state / "brain.sqlite").read_text(), "new")

    def test_a_restore_without_a_database_is_refused(self):
        (self.restored / "brain.sqlite").unlink()
        with self.assertRaises(bh.BootstrapError):
            bh.swap_in(self.state, self.restored, self.aside)
        self.assertEqual((self.state / "brain.sqlite").read_text(), "old")


class SystemImage(unittest.TestCase):
    def test_an_image_appears_only_once_formatted(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp)
        real = bh.ir.run
        seen = []

        def fake(*args, **kwargs):
            seen.append(args[0])
            if args[0] == "mkfs.ext4":
                raise bh.ir.InstallError("command_failed:mkfs.ext4")
            return ""
        bh.ir.run = fake
        try:
            with self.assertRaises(bh.ir.InstallError):
                bh.SystemHost().make_image(tmp / "data.img", "3G")
        finally:
            bh.ir.run = real
        self.assertEqual(seen, ["truncate", "mkfs.ext4"])
        self.assertEqual(list(tmp.iterdir()), [], "no partial image is left at any path")
        bh.ir.run = lambda *a, **k: ""
        try:
            bh.SystemHost().make_image(tmp / "data.img", "3G")
        finally:
            bh.ir.run = real
        self.assertEqual([p.name for p in tmp.iterdir()], ["data.img"])
        self.assertEqual((tmp / "data.img").stat().st_mode & 0o777, 0o600)


class Users(unittest.TestCase):
    def test_systemd_dynamic_users_are_not_accounts(self):
        self.assertTrue(bh.is_dynamic_uid(61184))
        self.assertTrue(bh.is_dynamic_uid(65519))
        self.assertFalse(bh.is_dynamic_uid(998))
        self.assertFalse(bh.is_dynamic_uid(65534))


class Cli(unittest.TestCase):
    def test_mode_flags_map_to_subcommands(self):
        self.assertEqual(bh.normalize_argv(["--check"]), ["check"])
        self.assertEqual(bh.normalize_argv(["--check", "--with-backup-timer"]), ["check", "--with-backup-timer"])
        self.assertEqual(bh.normalize_argv(["--dry-run", "--data-size", "3G"]), ["plan", "--data-size", "3G"])
        self.assertEqual(bh.normalize_argv(["apply", "--dry-run", "--bun", "b"]), ["plan", "--bun", "b"])
        self.assertEqual(bh.normalize_argv(["apply", "--bun", "b"]), ["apply", "--bun", "b"])


if __name__ == "__main__":
    unittest.main()
