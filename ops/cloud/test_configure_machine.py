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


class MigrationPlanTest(unittest.TestCase):
    """--migrate-budget-file (knowledge loop item 4): the only way to replace a bound budget."""

    def bound(self) -> dict:
        old = config()
        old["cloud_machine"]["budget"] = budget()
        return old

    def test_replaces_the_bound_budget_only_in_migration_mode(self):
        new_budget = budget(id="deepseek-flash-2026-11", limit_micro_cny=500_000_000)
        new, changes = cm.plan_machine_config(self.bound(), migrate_budget=new_budget)
        self.assertEqual(changes, ["budget_migration"])
        self.assertEqual(new["cloud_machine"]["budget"], new_budget)
        with self.assertRaises(cm.ir.InstallError) as caught:
            cm.plan_machine_config(self.bound(), budget=new_budget)
        self.assertEqual(caught.exception.args[0], "budget_immutable")

    def test_rerun_after_the_config_switched_is_unchanged_config(self):
        new_budget = budget(id="deepseek-flash-2026-11")
        old = self.bound()
        old["cloud_machine"]["budget"] = new_budget
        self.assertEqual(cm.plan_machine_config(old, migrate_budget=new_budget)[1], [])

    def test_migration_needs_a_bound_budget_a_new_id_and_the_provider_model(self):
        for old, target, code in (
            (config(), budget(id="x2"), "budget_migration_unbound"),
            (self.bound(), budget(limit_micro_cny=1), "budget_migration_same_id"),
            (self.bound(), budget(id="x2", model="deepseek-v4-pro"), "budget_model_mismatch"),
        ):
            with self.assertRaises(cm.ir.InstallError) as caught:
                cm.plan_machine_config(old, migrate_budget=target)
            self.assertEqual(caught.exception.args[0], code)
        with self.assertRaises(cm.ir.InstallError):
            cm.plan_machine_config(self.bound(), budget=budget(), migrate_budget=budget(id="x2"))

    def test_model_switch_is_a_budget_migration_to_the_new_model(self):
        # Knowledge loop item 10: the only way to change the analysis model.
        target = budget(id="deepseek-v4-pro-2026-11", model="deepseek-v4-pro")
        new, changes = cm.plan_machine_config(self.bound(), migrate_budget=target, switch_model=True)
        self.assertEqual(changes, ["budget_migration", "model_switch"])
        self.assertEqual(new["provider"], {"kind": "deepseek-api", "model": "deepseek-v4-pro", "transport": "unix-egress"})
        self.assertEqual(new["cloud_machine"]["budget"], target)
        # Re-running after the switch completed changes nothing.
        self.assertEqual(cm.plan_machine_config(new, migrate_budget=target, switch_model=True)[1], [])
        # Without --switch-model a different model is still refused; with it, the model must change.
        for kwargs, code in (
            ({"migrate_budget": target}, "budget_model_mismatch"),
            ({"migrate_budget": budget(id="x2"), "switch_model": True}, "model_switch_unchanged"),
            ({"migrate_budget": budget(id="x2", model="gpt-x"), "switch_model": True}, "budget_model_invalid"),
            ({"switch_model": True}, "model_switch_requires_migration"),
        ):
            with self.assertRaises(cm.ir.InstallError) as caught:
                cm.plan_machine_config(self.bound(), **kwargs)
            self.assertEqual(caught.exception.args[0], code)

    def test_arguments(self):
        switch = cm.parse_args(["--migrate-budget-file", "/x.json", "--carry", "committed", "--evidence", "e", "--switch-model"])
        self.assertTrue(switch.switch_model)
        with self.assertRaises(SystemExit):
            cm.parse_args(["--max-jobs", "3", "--switch-model"])
        ok = cm.parse_args(["--migrate-budget-file", "/x.json", "--carry", "committed", "--evidence", "usage-2026-10"])
        self.assertEqual((ok.migrate_budget_file, ok.carry, ok.evidence), ("/x.json", "committed", "usage-2026-10"))
        for bad in (
            ["--migrate-budget-file", "/x.json"],
            ["--migrate-budget-file", "/x.json", "--carry", "half", "--evidence", "e"],
            ["--migrate-budget-file", "/x.json", "--carry", "zero", "--evidence", "bad evidence"],
            ["--migrate-budget-file", "/x.json", "--budget-file", "/y.json", "--carry", "zero", "--evidence", "e"],
            ["--carry", "zero", "--evidence", "e", "--max-jobs", "3"],
        ):
            with self.assertRaises(SystemExit, msg=str(bad)):
                cm.parse_args(bad)

    def test_migration_cli_result_is_checked(self):
        self.assertEqual(cm.migration_result('{"ok":true,"status":"migrated","carried_committed":5}')["status"], "migrated")
        self.assertEqual(cm.migration_result('{"ok":true,"status":"already_migrated"}')["status"], "already_migrated")
        for bad in ('{"ok":false,"error":"budget_migration_not_drained"}', '{"ok":true,"status":"dry_run"}', "not json"):
            with self.assertRaises(cm.ir.InstallError):
                cm.migration_result(bad)


class MigrationRecoveryTest(unittest.TestCase):
    def ledger(self, *records) -> pathlib.Path:
        import sqlite3
        path = pathlib.Path(tempfile.mkdtemp()) / "brain.sqlite"
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE events(offset INTEGER PRIMARY KEY, event_json TEXT NOT NULL)")
            for kind, key, record in records:
                db.execute("INSERT INTO events(event_json) VALUES(?)", (json.dumps(
                    {"aggregate_type": "pa_bridge", "aggregate_id": key, "payload": {"decision": kind, "record": record}}),))
        return path

    def test_reads_binding_and_predecessor_from_the_ledger(self):
        db = self.ledger(("machine_budget_binding", "runtime", {"id": "a"}),
                         ("machine_budget_migration", "b", {"from": "a", "to": "b"}),
                         ("machine_budget_binding", "runtime", {"id": "b", "previous": "a"}))
        self.assertEqual(cm.bound_budget_id(db), "b")
        self.assertEqual(cm.migration_predecessor(db, "b"), "a")
        self.assertIsNone(cm.migration_predecessor(db, "c"))
        self.assertIsNone(cm.bound_budget_id(self.ledger()))

    def test_a_stopped_service_is_tolerated_only_in_a_mismatched_migration_state(self):
        errors = ["preflight_brain_active", "threshold_memory"]
        self.assertEqual(cm.migration_preflight(errors, recovering=True), ["threshold_memory"])
        self.assertEqual(cm.migration_preflight(errors, recovering=False), errors)
        self.assertEqual(cm.migration_preflight(["preflight_paused"], recovering=True), ["preflight_paused"])

    def test_recoverable_stopped_states(self):
        self.assertTrue(cm.migration_recovering("b", "a", "b", lambda: "a"))     # ledger done, config not
        self.assertTrue(cm.migration_recovering("a", "b", "b", lambda: None))    # config switched, ledger restored
        self.assertTrue(cm.migration_recovering("b", "b", "b", lambda: "a"))     # both done, never started
        self.assertFalse(cm.migration_recovering("a", "a", "b", lambda: None))   # first run: the service must be up
        self.assertFalse(cm.migration_recovering("b", "b", "b", lambda: None))   # no migration record
        self.assertFalse(cm.migration_recovering(None, "a", "b", lambda: None))
        # Stopped before the ledger committed: only a durable intent for exactly this migration counts.
        self.assertTrue(cm.migration_recovering("a", "a", "b", lambda: None, intent={"from": "a", "to": "b"}))
        self.assertFalse(cm.migration_recovering("a", "a", "b", lambda: None, intent={"from": "a", "to": "c"}))
        self.assertFalse(cm.migration_recovering("a", "a", "b", lambda: None, intent={"from": "x", "to": "b"}))

    def test_intent_file_round_trip(self):
        import unittest.mock as mock
        path = pathlib.Path(tempfile.mkdtemp()) / "intent.json"
        with mock.patch.object(cm, "INTENT", path):
            self.assertIsNone(cm.read_intent())
            cm.write_intent({"from": "a", "to": "b"})
            self.assertEqual(cm.read_intent(), {"from": "a", "to": "b"})
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            cm.clear_intent()
            self.assertIsNone(cm.read_intent())
            path.write_text("not json")
            self.assertIsNone(cm.read_intent())

    def test_predecessor_choice(self):
        # (bound id, configured id, target) -> from id passed to the CLI, or refusal
        self.assertEqual(cm.migration_from("a", "a", "b", lambda: None), "a")          # first run
        self.assertEqual(cm.migration_from("b", "a", "b", lambda: "a"), "a")           # ledger done, config not
        self.assertEqual(cm.migration_from("a", "b", "b", lambda: None), "a")          # config switched, ledger restored
        self.assertEqual(cm.migration_from("b", "b", "b", lambda: "a"), "a")           # both done: verify the record
        for args in (("c", "a", "b", lambda: None), ("b", "b", "b", lambda: None)):
            with self.assertRaises(cm.ir.InstallError):
                cm.migration_from(*args)


class MigrationRefusalTest(unittest.TestCase):
    def test_a_cli_refusal_keeps_its_fixed_code(self):
        from unittest.mock import patch
        refusal = cm.ir.InstallError("command_failed:systemd-run", 'noise\n{"ok":false,"error":"budget_migration_not_drained"}')
        with patch.object(cm.ir, "bun", side_effect=refusal):
            with self.assertRaises(cm.ir.InstallError) as caught:
                cm.run_migration(pathlib.Path("/r"), pathlib.Path("/s"), "a", pathlib.Path("/b.json"), "zero", "e", pathlib.Path("/w"), True)
        self.assertEqual(caught.exception.args[0], "budget_migration_refused")
        self.assertIn("budget_migration_not_drained", caught.exception.detail)
        other = cm.ir.InstallError("command_timeout:systemd-run")
        with patch.object(cm.ir, "bun", side_effect=other):
            with self.assertRaises(cm.ir.InstallError) as caught:
                cm.run_migration(pathlib.Path("/r"), pathlib.Path("/s"), "a", pathlib.Path("/b.json"), "zero", "e", pathlib.Path("/w"), False)
        self.assertEqual(caught.exception.args[0], "command_timeout:systemd-run")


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
