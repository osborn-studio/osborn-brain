"""Unit tests for the pure parts of configure_machine.py (no host access)."""

import importlib.util
import json
import os
import pathlib
import sqlite3
import tempfile
import time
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



A = "00000000-0000-4000-8000-00000000000a"
B = "00000000-0000-4000-8000-00000000000b"


def owner_config() -> dict:
    """A host already migrated to owners[] (A with the legacy 300 CNY budget)."""
    old = config()
    old["cloud_machine"]["budget"] = budget()
    return cm.migrate_owners_config(old)[0]


class OwnersTest(unittest.TestCase):
    """Spec 7.1: cloud_machine.owners[], add-owner / remove-owner, per_article_bound_micro_cny."""

    def test_article_bound_is_two_worst_case_calls_with_a_pinned_vector(self):
        # Same vector as tests/cloud-machine/owners.test.ts: 1M input tokens at 2 CNY/M, 8193 output at 8 CNY/M.
        self.assertEqual(cm.article_bound(budget()), 4_131_088)
        self.assertEqual(cm.bound_version(budget()), "366b3185e9b6b621")

    def test_a_declared_bound_must_equal_the_computed_one(self):
        self.assertEqual(cm.validate_budget(budget(per_article_bound_micro_cny=4_131_088))["per_article_bound_micro_cny"], 4_131_088)
        for bad in (1, 4_131_087, True, "4131088"):
            with self.assertRaises(cm.ir.InstallError):
                cm.validate_budget(budget(per_article_bound_micro_cny=bad))
        with self.assertRaises(cm.ir.InstallError) as caught:
            cm.with_bound(budget(per_article_bound_micro_cny=5))
        self.assertEqual(caught.exception.args[0], "bound_mismatch")

    def test_migrate_owners_converts_the_scalar_form_once(self):
        old = config()
        old["cloud_machine"]["budget"] = budget()
        new, changes = cm.migrate_owners_config(old)
        self.assertEqual(changes, ["owners_migrated"])
        machine = new["cloud_machine"]
        self.assertEqual(sorted(machine), ["owners", "producer_commit"])
        self.assertEqual(machine["owners"], [{"user": A, "max_jobs": 22, "budget": {**budget(), "per_article_bound_micro_cny": 4_131_088}}])
        self.assertEqual(cm.migrate_owners_config(new), (new, []), "idempotent")
        self.assertEqual(old, {**config(), "cloud_machine": {**config()["cloud_machine"], "budget": budget()}}, "input untouched")

    def test_migrate_owners_needs_a_bound_budget(self):
        with self.assertRaises(cm.ir.InstallError) as caught:
            cm.migrate_owners_config(config())
        self.assertEqual(caught.exception.args[0], "owner_budget_required")

    def test_add_owner_appends_and_converts_the_legacy_form_first(self):
        old = config()
        old["cloud_machine"]["budget"] = budget()
        new, changes = cm.plan_add_owner(old, B, 8, budget(id="deepseek-flash-50cny-b", limit_micro_cny=50_000_000))
        self.assertEqual(changes, ["owners_migrated", "owner_added"])
        owners = new["cloud_machine"]["owners"]
        self.assertEqual([o["user"] for o in owners], [A, B])
        self.assertEqual(owners[1]["max_jobs"], 8)
        self.assertEqual(owners[1]["budget"]["per_article_bound_micro_cny"], 4_131_088)
        again, changes = cm.plan_add_owner(owner_config(), B, 8, budget(id="b2"))
        self.assertEqual(changes, ["owner_added"])
        self.assertEqual(len(again["cloud_machine"]["owners"]), 2)

    def test_add_owner_refusals(self):
        base = owner_config()
        for args, code in (
            ((A, 8, budget(id="other")), "owner_exists"),
            ((B, 8, budget()), "budget_id_not_unique"),
            (("not-a-uuid", 8, budget(id="x")), "owner_invalid"),
            ((B, 0, budget(id="x")), "max_jobs_invalid"),
            ((B, 2001, budget(id="x")), "max_jobs_invalid"),
            ((B, 8, budget(id="x", model="deepseek-v4-pro")), "budget_model_mismatch"),
        ):
            with self.assertRaises(cm.ir.InstallError, msg=code) as caught:
                cm.plan_add_owner(base, *args)
            self.assertEqual(caught.exception.args[0], code)

    def test_owner_limit(self):
        old = owner_config()
        for i in range(1, cm.MAX_OWNERS):
            old, _ = cm.plan_add_owner(old, f"00000000-0000-4000-8000-0000000001{i:02x}", 1, budget(id=f"b{i}"))
        with self.assertRaises(cm.ir.InstallError) as caught:
            cm.plan_add_owner(old, B, 1, budget(id="one-too-many"))
        self.assertEqual(caught.exception.args[0], "owners_limit")

    def test_mixed_forms_are_refused(self):
        mixed = owner_config()
        mixed["cloud_machine"]["owner"] = A
        with self.assertRaises(cm.ir.InstallError) as caught:
            cm.owners_of(mixed["cloud_machine"])
        self.assertEqual(caught.exception.args[0], "owners_mixed_forms")

    def test_remove_owner(self):
        two, _ = cm.plan_add_owner(owner_config(), B, 8, budget(id="b2"))
        new, changes = cm.plan_remove_owner(two, B)
        self.assertEqual(changes, ["owner_removed"])
        self.assertEqual([o["user"] for o in new["cloud_machine"]["owners"]], [A])
        for old, user, code in ((new, A, "owner_last"), (two, "00000000-0000-4000-8000-00000000000c", "owner_unknown"),
                                (config(), A, "owners_not_migrated")):
            with self.assertRaises(cm.ir.InstallError) as caught:
                cm.plan_remove_owner(old, user)
            self.assertEqual(caught.exception.args[0], code)

    def test_per_owner_settings(self):
        two, _ = cm.plan_add_owner(owner_config(), B, 8, budget(id="b2"))
        new, changes = cm.plan_owner_setting(two, B, max_jobs=12)
        self.assertEqual(changes, ["max_jobs"])
        self.assertEqual([o["max_jobs"] for o in new["cloud_machine"]["owners"]], [22, 12])
        migrated, changes = cm.plan_owner_setting(two, B, migrate_budget=budget(id="b3"))
        self.assertEqual(changes, ["budget_migration"])
        self.assertEqual(migrated["cloud_machine"]["owners"][1]["budget"]["id"], "b3")
        with self.assertRaises(cm.ir.InstallError) as caught:  # budget ids stay unique across owners
            cm.plan_owner_setting(two, B, migrate_budget=budget())
        self.assertEqual(caught.exception.args[0], "budget_id_not_unique")
        with self.assertRaises(cm.ir.InstallError):
            cm.plan_owner_setting(two, "00000000-0000-4000-8000-00000000000c", max_jobs=3)

    def test_pending_feedback_is_a_boolean_in_every_mode(self):
        for text, expected in (("on", True), ("off", False)):
            self.assertIs(cm.parse_args(["--pending-feedback", text]).pending_feedback, expected)
            self.assertIs(cm.parse_args(["--pending-feedback", text, "--user", B]).pending_feedback, expected)

    def test_subcommand_arguments(self):
        a = cm.parse_args(["add-owner", "--user", B, "--max-jobs", "8", "--budget-file", "/x.json", "--dry-run"])
        self.assertEqual((a.command, a.user, a.max_jobs, a.budget_file, a.dry_run), ("add-owner", B, 8, "/x.json", True))
        self.assertEqual(cm.parse_args(["remove-owner", "--user", B]).command, "remove-owner")
        self.assertEqual(cm.parse_args(["migrate-owners"]).command, "migrate-owners")
        self.assertIsNone(cm.parse_args(["--max-jobs", "5"]).command)
        with self.assertRaises(SystemExit):
            cm.parse_args(["add-owner", "--user", B])

    def test_active_users_sees_unfinished_tasks_per_user(self):
        with tempfile.TemporaryDirectory() as d:
            db = pathlib.Path(d) / "brain.sqlite"
            con = sqlite3.connect(db)
            con.execute("create table events(offset integer primary key, event_json text)")
            def state(offset, ident, user, phase):
                record = {"id": ident, "phase": phase, "job_id": None, **({"user": user} if user else {})}
                con.execute("insert into events values (?,?)", (offset, json.dumps({"aggregate_type": "pa_bridge", "aggregate_id": ident,
                            "payload": {"decision": "cloud_machine_state", "record": record}})))
            state(1, "s1", A, "running")
            state(2, "s2", B, "published")
            state(3, "s3", None, "claimed")
            state(4, "s1", A, "published")  # later record wins
            con.commit()
            con.close()
            self.assertEqual(cm.active_users(db), {"*"})

    def test_stale_reclamation_is_serialized_by_a_mutex(self):
        with tempfile.TemporaryDirectory() as d:
            lock = pathlib.Path(d) / "keys" / ".ops.lock"
            lock.parent.mkdir()
            lock.write_text(json.dumps({"pid": 2**22 + 4242, "at": 0}))
            mutex = lock.with_name(lock.name + ".reclaim")
            mutex.write_text("")  # another process is mid-reclaim
            with self.assertRaises(cm.OperationLocked):
                with cm.key_operation_lock(lock):
                    pass
            self.assertTrue(lock.exists())
            os.utime(mutex, (time.time() - 60, time.time() - 60))  # that reclaimer died
            with self.assertRaises(cm.OperationLocked):
                with cm.key_operation_lock(lock):
                    pass
            with cm.key_operation_lock(lock):
                self.assertEqual(json.loads(lock.read_text())["pid"], os.getpid())
            self.assertFalse(mutex.exists())

    def test_key_operation_lock_is_exclusive_and_replaces_a_dead_holder(self):
        with tempfile.TemporaryDirectory() as d:
            lock = pathlib.Path(d) / "keys" / ".ops.lock"
            with cm.key_operation_lock(lock):
                with self.assertRaises(cm.OperationLocked):
                    with cm.key_operation_lock(lock):
                        pass
            self.assertFalse(lock.exists())
            lock.parent.mkdir(exist_ok=True)
            lock.write_text(json.dumps({"pid": 2**22 + 12345, "at": 0}))  # no such process
            with cm.key_operation_lock(lock):
                self.assertEqual(json.loads(lock.read_text())["pid"], os.getpid())
            # A holder that died before writing its pid: fresh files wait, old ones are stale.
            lock.write_text("")
            with self.assertRaises(cm.OperationLocked):
                with cm.key_operation_lock(lock):
                    pass
            os.utime(lock, (time.time() - 60, time.time() - 60))
            with cm.key_operation_lock(lock):
                self.assertEqual(json.loads(lock.read_text())["pid"], os.getpid())


if __name__ == "__main__":
    unittest.main()
