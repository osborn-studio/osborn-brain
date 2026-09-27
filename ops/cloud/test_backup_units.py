"""The daily backup export runs only while Brain runs, only on loopback, with bounded writes."""

import pathlib
import unittest

HERE = pathlib.Path(__file__).resolve().parent


def directives(name: str) -> list[str]:
    return [line.strip() for line in (HERE / name).read_text().splitlines() if line.strip() and not line.startswith("#")]


class BackupUnits(unittest.TestCase):
    def test_service_needs_a_running_brain_and_never_starts_it(self):
        lines = directives("osborn-brain-backup.service")
        for line in ("Type=oneshot", "Requisite=osborn-brain.service", "After=osborn-brain.service osborn-brain-console.socket",
                     "ExecStart=/usr/bin/python3 -I /opt/osborn-brain/backup/backup_export.py",
                     "ProtectSystem=strict", "ReadWritePaths=/var/backups/osborn-brain /var/lib/osborn-brain/state/backups /run",
                     "ProtectHome=yes", "PrivateTmp=yes", "NoNewPrivileges=yes", "IPAddressDeny=any", "IPAddressAllow=localhost",
                     "RestrictAddressFamilies=AF_INET AF_UNIX", "MemoryMax=256M", "CPUQuota=25%", "Nice=10", "IOWeight=10",
                     "TimeoutStartSec=900", "Slice=osbornbrain.slice"):
            self.assertIn(line, lines)
        self.assertFalse([l for l in lines if l.startswith(("Requires=", "Wants=", "BindsTo=")) and "osborn-brain.service" in l])

    def test_timer_runs_daily_and_catches_up(self):
        lines = directives("osborn-brain-backup.timer")
        for line in ("OnCalendar=*-*-* 03:30:00", "Persistent=true", "RandomizedDelaySec=10min",
                     "Unit=osborn-brain-backup.service", "WantedBy=timers.target"):
            self.assertIn(line, lines)


if __name__ == "__main__":
    unittest.main()
