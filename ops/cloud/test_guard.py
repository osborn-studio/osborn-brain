"""Unit tests for guard.py threshold evaluation (no host access)."""

import importlib.util
import pathlib
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("guard", HERE / "guard.py")
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)

GIB = 1024**3
SAR_CPU = """Linux 6.8.0-124-generic (VM-4-7-ubuntu) 	09/27/26 	_x86_64_	(2 CPU)

11:30:01        CPU     %user     %nice   %system   %iowait    %steal     %idle
11:40:01        all      0.93      0.24      0.78      0.14      0.00     97.90
11:50:01        all      0.93      0.24      0.78      0.14      0.00     {a}
12:00:01        all      0.91      0.23      0.78      0.13      0.00     {b}
12:10:01        all      0.91      0.23      0.78      0.13      0.00     {c}
Average:        all      0.96      0.25      0.79      0.15      0.00     97.86
"""
SAR_DISK = """Linux 6.8.0-124-generic (VM-4-7-ubuntu) 	09/27/26 	_x86_64_	(2 CPU)

11:50:01          DEV       tps     rkB/s     wkB/s     dkB/s   areq-sz    aqu-sz     await     %util
12:00:01          vda      1.20      0.00     12.00      0.00     10.00      0.00      0.40      0.10
12:00:01        loop0      0.10      0.00      1.00      0.00     10.00      0.00      9.00      0.01
12:10:01          vda      1.20      0.00     12.00      0.00     10.00      0.00      {w}      0.10
12:10:01        loop0      0.10      0.00      1.00      0.00     10.00      0.00      0.10      0.01
Average:          vda      1.20      0.00     12.00      0.00     10.00      0.00      0.40      0.10
"""
CONTAINERS = {"portal-caddy": "277fea38b577 2026-09-11T05:18:32 0", "keycloak-db": "97398299a9b1 2026-07-26T11:44:12 0"}


def sample(**patch):
    base = {
        "mem_available_bytes": 5 * GIB,
        "cpu_used_percent": [2.1, 2.0, 1.9],
        "root_free_bytes": 34 * 10**9,
        "root_inode_use": 0.10,
        "brain_volume_use": 0.11,
        "io_await_ms": 0.4,
        "containers": dict(CONTAINERS),
        "keycloak_health": "healthy",
    }
    base.update(patch)
    return base


class Parse(unittest.TestCase):
    def test_sar_cpu_returns_used_percent_of_the_newest_samples(self):
        text = SAR_CPU.format(a="97.00", b="30.00", c="10.00")
        self.assertEqual(guard.parse_sar_cpu(text, 3), [3.0, 70.0, 90.0])

    def test_sar_disk_returns_the_newest_await_for_the_device(self):
        self.assertEqual(guard.parse_sar_await(SAR_DISK.format(w="25.50"), "vda"), 25.5)

    def test_unparseable_sar_output_is_a_monitoring_gap(self):
        self.assertIsNone(guard.parse_sar_await("", "vda"))
        self.assertEqual(guard.parse_sar_cpu("", 3), [])


class Host(unittest.TestCase):
    def test_healthy_sample_passes(self):
        self.assertEqual(guard.evaluate_host(CONTAINERS, sample()), [])

    def test_each_m0_threshold_trips(self):
        cases = {
            "memory_below_3gib": {"mem_available_bytes": 3 * GIB - 1},
            "cpu_over_60_for_30_minutes": {"cpu_used_percent": [61.0, 75.0, 90.0]},
            "root_free_below_20gb": {"root_free_bytes": 19 * 10**9},
            "root_inodes_over_50": {"root_inode_use": 0.51},
            "brain_volume_over_80": {"brain_volume_use": 0.81},
            "io_await_over_20ms": {"io_await_ms": 20.1},
            "keycloak_not_healthy": {"keycloak_health": "unhealthy"},
        }
        for code, patch in cases.items():
            with self.subTest(code=code):
                self.assertEqual(guard.evaluate_host(CONTAINERS, sample(**patch)), [code])

    def test_cpu_needs_three_consecutive_high_samples(self):
        self.assertEqual(guard.evaluate_host(CONTAINERS, sample(cpu_used_percent=[90.0, 40.0, 90.0])), [])

    def test_shared_container_changes_trip(self):
        restarted = dict(CONTAINERS, **{"portal-caddy": "277fea38b577 2026-09-27T03:00:00 1"})
        self.assertEqual(guard.evaluate_host(CONTAINERS, sample(containers=restarted)), ["container_changed:portal-caddy"])
        missing = {"keycloak-db": CONTAINERS["keycloak-db"]}
        self.assertEqual(guard.evaluate_host(CONTAINERS, sample(containers=missing)), ["container_changed:portal-caddy"])

    def test_missing_measurements_are_breaches(self):
        breaches = guard.evaluate_host(CONTAINERS, sample(cpu_used_percent=[], io_await_ms=None, keycloak_health=None))
        self.assertEqual(breaches, ["monitoring_gap:cpu", "monitoring_gap:io", "keycloak_not_healthy"])


class Portal(unittest.TestCase):
    def ok(self, seconds=1.13):
        return {"status": 200, "seconds": seconds}

    def test_healthy_history_passes(self):
        self.assertEqual(guard.evaluate_portal([self.ok()] * 10), [])

    def test_two_consecutive_errors_trip_but_one_does_not(self):
        err = {"status": 502, "seconds": 0.2}
        self.assertEqual(guard.evaluate_portal([self.ok()] * 8 + [err, self.ok()]), [])
        self.assertEqual(guard.evaluate_portal([self.ok()] * 8 + [err, err]), ["portal_unavailable"])
        self.assertEqual(guard.evaluate_portal([self.ok(), {"status": None, "seconds": None}, {"status": None, "seconds": None}]), ["portal_unavailable"])

    def test_p95_over_limit_across_ten_checks_trips(self):
        slow = [self.ok(2.5)] * 10
        self.assertEqual(guard.evaluate_portal(slow), ["portal_latency"])
        self.assertEqual(guard.evaluate_portal([self.ok(2.5)] * 9), [])
        self.assertEqual(guard.evaluate_portal([self.ok()] * 9 + [self.ok(9.0)]), ["portal_latency"])
        self.assertEqual(guard.evaluate_portal([self.ok()] * 5 + [self.ok(9.0)] + [self.ok()] * 10), [])

    def test_redirects_count_as_available(self):
        self.assertEqual(guard.evaluate_portal([{"status": 308, "seconds": 0.3}] * 10), [])


if __name__ == "__main__":
    unittest.main()
