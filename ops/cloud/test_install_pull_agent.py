"""The Mac pull agent is rendered to run entirely from the internal disk (macOS TCC blocks the SSD)."""

import importlib.util
import pathlib
import plistlib
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("install_pull_agent", HERE / "install_pull_agent.py")
ia = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ia)

HOME = pathlib.Path("/Users/example")
TEMPLATE = (HERE.parent / "launchd/com.osborn.brain-cloud-backup-pull.plist.in").read_text()


class Render(unittest.TestCase):
    def test_everything_the_agent_touches_is_on_the_internal_disk(self):
        text = ia.render_plist(TEMPLATE, HOME)
        self.assertNotIn("@", text.replace("osborn-brain-cloud-backup", ""))
        plist = plistlib.loads(text.encode())
        args = plist["ProgramArguments"]
        base = HOME / ".osborn/brain-cloud-backup"
        self.assertEqual(args[:3], ["/usr/bin/python3", str(base / "bin/backup_pull.py"), "pull"])
        self.assertEqual(args[args.index("--verifier") + 1], str(base / "bin/backup-verifier.js"))
        self.assertEqual(args[args.index("--dest") + 1], str(base / "exports"))
        self.assertEqual(args[args.index("--key") + 1], str(base / "recipient-key.pem"))
        self.assertNotIn("--repo", args)
        for value in args + [plist["StandardOutPath"], plist["StandardErrorPath"]]:
            self.assertFalse(str(value).startswith("/Volumes/"), value)
        self.assertEqual(plist["Label"], "com.osborn.brain-cloud-backup-pull")
        self.assertEqual((plist["StartCalendarInterval"]["Hour"], plist["StartCalendarInterval"]["Minute"]), (13, 30))

    def test_external_volume_paths_are_refused(self):
        for bad in ("/Volumes/AIMATE_WORK/x", "/Volumes/other"):
            with self.subTest(bad=bad), self.assertRaisesRegex(ia.InstallError, "external_volume"):
                ia.require_internal(pathlib.Path(bad))
        ia.require_internal(HOME / ".osborn")


class FirstInstall(unittest.TestCase):
    def test_a_fresh_account_without_launchagents_gets_a_loaded_agent(self):
        import tempfile

        with tempfile.TemporaryDirectory() as t:
            home = pathlib.Path(t)
            base = home / ".osborn/brain-cloud-backup"
            base.mkdir(parents=True)
            (base / "recipient-key.pem").write_text("key")
            (base / "recipient-cert.pem").write_text("cert")
            calls = []

            def bundle(out):
                out.write_text("// bundled verifier")

            def launchctl(*args):
                calls.append(args)
                return 0

            receipt = ia.install(home, bundle=bundle, launchctl=launchctl)
            plist = home / "Library/LaunchAgents/com.osborn.brain-cloud-backup-pull.plist"
            self.assertTrue(plist.is_file())
            self.assertEqual((base / "bin/backup-verifier.js").read_text(), "// bundled verifier")
            self.assertEqual((base / "bin/backup_pull.py").read_bytes(), (HERE / "backup_pull.py").read_bytes())
            self.assertEqual((base / "exports").stat().st_mode & 0o777, 0o700)
            self.assertEqual([c[0] for c in calls], ["bootout", "bootstrap"])
            self.assertEqual(receipt["status"], "installed")

    def test_missing_key_is_refused_before_anything_is_written(self):
        import tempfile

        with tempfile.TemporaryDirectory() as t:
            home = pathlib.Path(t)
            with self.assertRaisesRegex(ia.InstallError, "missing_recipient-key.pem"):
                ia.install(home, bundle=lambda out: None, launchctl=lambda *a: 0)
            self.assertFalse((home / "Library").exists())


if __name__ == "__main__":
    unittest.main()
