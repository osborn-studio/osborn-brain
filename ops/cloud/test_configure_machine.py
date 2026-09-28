"""Unit tests for the pure parts of configure_machine.py (no host access)."""

import importlib.util
import json
import pathlib
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("configure_machine", HERE / "configure_machine.py")
cm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cm)


def config() -> dict:
    return {
        "schema_version": 1,
        "service": {"label": "com.osborn.brain-local", "uid": 999, "port": 43127},
        "runtime_root": "/var/lib/osborn-brain/state",
        "source_roots": ["/var/lib/osborn-brain/state/sources"],
        "provider": {"kind": "deepseek-api", "model": "deepseek-flash", "transport": "unix-egress"},
        "cloud_machine": {"owner": "00000000-0000-4000-8000-00000000000a", "producer_commit": "a" * 40, "max_jobs": 22},
        "dependencies": {"curator": {"package_root": "/opt/osborn-brain/release-x/curator"}},
    }


def budget(**overrides) -> dict:
    value = {
        "id": "deepseek-flash-300cny-v1",
        "model": "deepseek-flash",
        "limit_micro_cny": 300_000_000,
        "input_micro_cny_per_million": 2_000_000,
        "output_micro_cny_per_million": 8_000_000,
        "input_token_ceiling": 1_000_000,
        "tariff_version": "deepseek-official-peak-2026-09-28",
        "tariff_source": "https://api-docs.deepseek.com/zh-cn/quick_start/pricing",
    }
    value.update(overrides)
    return value


class PlanTest(unittest.TestCase):
    def test_changes_only_the_requested_machine_settings(self):
        old = config()
        new, changes = cm.plan_machine_config(old, max_jobs=122, pending_feedback=True, budget=budget())
        self.assertEqual(changes, ["max_jobs", "pending_feedback", "budget"])
        self.assertEqual(new["cloud_machine"]["max_jobs"], 122)
        self.assertIs(new["cloud_machine"]["pending_feedback"], True)
        self.assertEqual(new["cloud_machine"]["budget"], budget())
        rest = {k: v for k, v in new.items() if k != "cloud_machine"}
        self.assertEqual(rest, {k: v for k, v in old.items() if k != "cloud_machine"})
        self.assertEqual({k: new["cloud_machine"][k] for k in ("owner", "producer_commit")},
                         {k: old["cloud_machine"][k] for k in ("owner", "producer_commit")})
        self.assertEqual(old, config(), "the input is not mutated")

    def test_unchanged_values_are_not_changes(self):
        old = config()
        old["cloud_machine"].update(pending_feedback=True, budget=budget())
        new, changes = cm.plan_machine_config(old, max_jobs=22, pending_feedback=True, budget=budget())
        self.assertEqual((new, changes), (old, []))
        self.assertEqual(cm.plan_machine_config(old)[1], [])

    def test_a_budget_is_immutable_once_bound(self):
        old = config()
        old["cloud_machine"]["budget"] = budget()
        for other in (budget(id="another"), budget(limit_micro_cny=400_000_000)):
            with self.assertRaises(cm.ir.InstallError) as caught:
                cm.plan_machine_config(old, budget=other)
            self.assertEqual(caught.exception.args[0], "budget_immutable")

    def test_budget_model_must_match_the_provider(self):
        with self.assertRaises(cm.ir.InstallError) as caught:
            cm.plan_machine_config(config(), budget=budget(model="deepseek-v4-pro"))
        self.assertEqual(caught.exception.args[0], "budget_model_mismatch")

    def test_bounds_and_types(self):
        for value in (0, 2001, True, 1.5, "10"):
            with self.assertRaises(cm.ir.InstallError):
                cm.plan_machine_config(config(), max_jobs=value)
        for value in (1, "yes"):
            with self.assertRaises(cm.ir.InstallError):
                cm.plan_machine_config(config(), pending_feedback=value)

    def test_refuses_configs_that_are_not_the_cloud_worker(self):
        cases = []
        c = config(); c["runtime_root"] = "/tmp/x"; cases.append(c)
        c = config(); c["provider"]["transport"] = "direct"; cases.append(c)
        c = config(); c["ima_inbox"] = {"root": "/x"}; cases.append(c)
        c = config(); del c["cloud_machine"]; cases.append(c)
        for c in cases:
            with self.assertRaises(cm.ir.InstallError):
                cm.plan_machine_config(c, max_jobs=30)


class BudgetFileTest(unittest.TestCase):
    def write(self, value) -> pathlib.Path:
        d = tempfile.mkdtemp()
        path = pathlib.Path(d) / "budget.json"
        path.write_text(json.dumps(value))
        return path

    def test_accepts_the_schema(self):
        self.assertEqual(cm.load_budget(self.write(budget())), budget())

    def test_rejects_anything_the_runtime_schema_rejects(self):
        bad = [
            budget(id="has space"), budget(id="x" * 81), budget(model="gpt"),
            budget(limit_micro_cny=0), budget(limit_micro_cny=2 ** 53), budget(limit_micro_cny=True),
            budget(input_micro_cny_per_million=1.5), budget(output_micro_cny_per_million=-1),
            budget(input_token_ceiling="1000000"), budget(tariff_version=""), budget(tariff_version="v" * 129),
            budget(tariff_source="http://insecure.example"), budget(tariff_source="https://" + "a" * 2050),
            {**budget(), "extra": 1}, {k: v for k, v in budget().items() if k != "tariff_source"}, [budget()],
        ]
        for value in bad:
            with self.assertRaises(cm.ir.InstallError, msg=str(value)[:80]):
                cm.load_budget(self.write(value))


class ActiveTest(unittest.TestCase):
    def test_an_inactive_or_failed_unit_is_not_active_rather_than_an_error(self):
        import subprocess
        real = cm.subprocess.run
        try:
            for code, out, expected in ((0, "active\n", True), (3, "failed\n", False), (3, "inactive\n", False)):
                cm.subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, code, out, "")
                self.assertIs(cm.brain_active(), expected)
        finally:
            cm.subprocess.run = real


class ArgumentsTest(unittest.TestCase):
    def test_parses_settings(self):
        a = cm.parse_args(["--max-jobs", "122", "--pending-feedback", "on", "--dry-run"])
        self.assertEqual((a.max_jobs, a.pending_feedback, a.dry_run, a.budget_file), (122, True, True, None))
        self.assertIs(cm.parse_args(["--pending-feedback", "off"]).pending_feedback, False)

    def test_requires_at_least_one_setting(self):
        with self.assertRaises(SystemExit):
            cm.parse_args(["--dry-run"])


if __name__ == "__main__":
    unittest.main()
