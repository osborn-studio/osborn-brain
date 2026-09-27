"""Unit tests for guard.py threshold evaluation (no host access)."""

import importlib.util
import json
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


SAR_ISO = """Linux 6.8.0-124-generic (VM-4-7-ubuntu) 	2026-09-27 	_x86_64_	(2 CPU)

11:40:01        CPU     %user     %nice   %system   %iowait    %steal     %idle
11:50:01        all      0.93      0.24      0.78      0.14      0.00     90.00
12:00:01        all      0.91      0.23      0.78      0.13      0.00     80.00
12:10:01        all      0.91      0.23      0.78      0.13      0.00     70.00
Average:        all      0.96      0.25      0.79      0.15      0.00     80.00
"""


class Freshness(unittest.TestCase):
    NOW = guard.datetime.datetime(2026, 9, 27, 12, 15)

    def test_samples_carry_the_header_date(self):
        samples = guard.parse_sar_cpu_samples(SAR_ISO)
        self.assertEqual(samples[-1], (guard.datetime.datetime(2026, 9, 27, 12, 10, 1), 30.0))
        self.assertEqual(guard.parse_sar_cpu_samples(SAR_CPU.format(a="90", b="80", c="70"))[0][0].date(), guard.datetime.date(2026, 9, 27))

    def test_current_contiguous_samples_are_used(self):
        self.assertEqual(guard.recent(guard.parse_sar_cpu_samples(SAR_ISO), self.NOW, 3), [10.0, 20.0, 30.0])

    def test_stale_samples_are_a_gap(self):
        later = self.NOW + guard.datetime.timedelta(hours=2)
        self.assertEqual(guard.recent(guard.parse_sar_cpu_samples(SAR_ISO), later, 3), [])

    def test_a_hole_in_the_samples_is_a_gap(self):
        holed = SAR_ISO.replace("12:00:01        all      0.91      0.23      0.78      0.13      0.00     80.00\n", "")
        self.assertEqual(guard.recent(guard.parse_sar_cpu_samples(holed), self.NOW, 3), [])

    def test_only_yesterday_is_a_gap(self):
        yesterday = SAR_ISO.replace("2026-09-27", "2026-09-26")
        self.assertEqual(guard.recent(guard.parse_sar_cpu_samples(yesterday), self.NOW, 3), [])

    def test_await_uses_the_newest_fresh_sample(self):
        disk = SAR_DISK.format(w="25.50")
        samples = guard.parse_sar_await_samples(disk, "vda")
        self.assertEqual(guard.recent(samples, guard.datetime.datetime(2026, 9, 27, 12, 15), 1), [25.5])
        self.assertEqual(guard.recent(samples, guard.datetime.datetime(2026, 9, 27, 13, 15), 1), [])


class Collection(unittest.TestCase):
    def test_a_failing_collector_becomes_a_monitoring_gap_breach(self):
        def boom():
            raise OSError("docker: timeout")

        collectors = dict(guard.HOST_COLLECTORS, containers=boom, keycloak_health=lambda: "healthy",
                          mem_available_bytes=lambda: 5 * GIB, cpu_used_percent=lambda: [1.0, 1.0, 1.0],
                          root=lambda: (34 * 10**9, 0.1), brain_volume_use=lambda: 0.1, io_await_ms=lambda: 0.1)
        sample = guard.host_sample(collectors)
        self.assertIsNone(sample["containers"])
        self.assertEqual(guard.evaluate_host(CONTAINERS, sample), ["monitoring_gap:containers"])

    def test_every_missing_measurement_is_named(self):
        self.assertEqual(guard.evaluate_host({}, {"cpu_used_percent": [1.0, 1.0, 1.0], "io_await_ms": 0.1, "keycloak_health": "healthy", "containers": {}}),
                         ["monitoring_gap:memory", "monitoring_gap:root", "monitoring_gap:brain_volume"])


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


class Baseline(unittest.TestCase):
    def collectors(self):
        return {"mem_available_bytes": lambda: 5 * GIB, "cpu_used_percent": lambda: [1.0, 1.0, 1.0],
                "root": lambda: (34 * 10**9, 0.1), "brain_volume_use": lambda: 0.1, "io_await_ms": lambda: 0.1,
                "containers": lambda: dict(CONTAINERS), "keycloak_health": lambda: "healthy"}

    def test_unreadable_or_invalid_baselines_are_breaches_that_reach_the_stop_path(self):
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d)
            (root / "bad.json").write_text("{not json")
            (root / "wrong.json").write_text(json.dumps(["not", "a", "map"]))
            for name in ("missing.json", "bad.json", "wrong.json"):
                stops = []
                with self.subTest(name=name):
                    code, result = guard.run_host(root / name, self.collectors(), stop=lambda: stops.append(1) or True)
                    self.assertEqual(code, 3)
                    self.assertIn("monitoring_gap:baseline", result["breaches"])
                    self.assertEqual(stops, [1])
                    self.assertTrue(result["brain_stopped"])

    def test_valid_baseline_passes_without_stopping(self):
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            path = pathlib.Path(d) / "baseline.json"
            path.write_text(json.dumps(CONTAINERS))
            stops = []
            code, result = guard.run_host(path, self.collectors(), stop=lambda: stops.append(1) or True)
            self.assertEqual((code, result["breaches"], stops), (0, [], []))

    def test_without_stop_on_breach_nothing_is_stopped(self):
        code, result = guard.run_host(pathlib.Path("/nonexistent/baseline.json"), self.collectors(), stop=None)
        self.assertEqual(code, 3)
        self.assertNotIn("brain_stopped", result)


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

    def test_a_timeout_counts_toward_latency(self):
        timeout = {"status": None, "seconds": 15.0}
        self.assertEqual(guard.evaluate_portal([self.ok()] * 9 + [timeout]), ["portal_latency"])

    def test_probe_keeps_elapsed_time_when_the_request_fails(self):
        import socket

        def timing_out(request, timeout):
            raise socket.timeout("timed out")

        entry = guard.portal_probe("https://daoplatform.ai/", opener=timing_out)
        self.assertIsNone(entry["status"])
        self.assertIsInstance(entry["seconds"], float)

    def test_probe_reads_the_whole_page_and_a_stalled_transfer_fails(self):
        import socket

        class Response:
            status = 200

            def __init__(self, chunks):
                self.chunks = list(chunks)

            def read(self, size):
                item = self.chunks.pop(0) if self.chunks else b""
                if isinstance(item, Exception):
                    raise item
                return item

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        whole = guard.portal_probe("https://x/", opener=lambda r, timeout: Response([b"a" * 10, b"b" * 10, b""]))
        self.assertEqual(whole["status"], 200)
        stalled = guard.portal_probe("https://x/", opener=lambda r, timeout: Response([b"a", socket.timeout("stall")]))
        self.assertIsNone(stalled["status"])
        self.assertIsInstance(stalled["seconds"], float)

    def test_the_overall_deadline_interrupts_a_trickling_transfer(self):
        import time as _time

        class Trickle:
            status = 200
            headers = {}

            def read(self, size):
                _time.sleep(0.4)
                return b"a"

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        original = guard.PORTAL_TIMEOUT_S
        guard.PORTAL_TIMEOUT_S = 0.2
        try:
            started = _time.monotonic()
            entry = guard.portal_probe("https://x/", opener=lambda r, timeout: Trickle())
            waited = _time.monotonic() - started
        finally:
            guard.PORTAL_TIMEOUT_S = original
        self.assertIsNone(entry["status"])
        self.assertLess(waited, 0.35)
        self.assertGreaterEqual(entry["seconds"], 0.2)

    def test_a_body_shorter_than_its_content_length_is_unavailable(self):
        class Short:
            status = 200
            headers = {"Content-Length": "100"}

            def __init__(self):
                self.chunks = [b"a"]

            def read(self, size):
                return self.chunks.pop(0) if self.chunks else b""

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        self.assertIsNone(guard.portal_probe("https://x/", opener=lambda r, timeout: Short())["status"])

    def test_malformed_http_is_an_unavailable_sample(self):
        import http.client

        for error in (http.client.BadStatusLine("garbage"), http.client.IncompleteRead(b"x")):
            def broken(request, timeout, error=error):
                raise error

            with self.subTest(error=type(error).__name__):
                entry = guard.portal_probe("https://x/", opener=broken)
                self.assertIsNone(entry["status"])
                self.assertIsInstance(entry["seconds"], float)

    def test_redirects_count_as_available(self):
        self.assertEqual(guard.evaluate_portal([{"status": 308, "seconds": 0.3}] * 10), [])


if __name__ == "__main__":
    unittest.main()
