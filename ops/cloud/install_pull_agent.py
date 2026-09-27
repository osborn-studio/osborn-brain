#!/usr/bin/env python3
"""Install the Mac's daily cloud-backup pull so that launchd never needs the external SSD.

  python3 ops/cloud/install_pull_agent.py [--import-from <existing export dir>]

macOS TCC stops launchd jobs from reading the external SSD that holds this repository (the
same restriction breaks other SSD-backed agents). The repository stays on the SSD; what launchd
runs is a deployed copy on the internal disk, like the installed Brain runtime:
  ~/.osborn/brain-cloud-backup/bin/backup_pull.py        (copied from ops/cloud)
  ~/.osborn/brain-cloud-backup/bin/backup-verifier.js    (bun build of ops/cloud/backup-verifier.ts)
  ~/.osborn/brain-cloud-backup/exports/                  (ciphertexts + sidecars, 30 kept)
The key and certificate already live in ~/.osborn/brain-cloud-backup/. Nothing is uploaded.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import plistlib
import shutil
import subprocess
import sys

P = pathlib.Path
HERE = P(__file__).resolve().parent
REPO = HERE.parent.parent
LABEL = "com.osborn.brain-cloud-backup-pull"


class InstallError(Exception):
    """A refusal with a stable code."""


def require_internal(path: P) -> None:
    if str(path).startswith("/Volumes/"):
        raise InstallError("external_volume")


def render_plist(template: str, home: P) -> str:
    text = template.replace("@HOME@", str(home))
    plist = plistlib.loads(text.encode())
    for value in [*plist["ProgramArguments"], plist["StandardOutPath"], plist["StandardErrorPath"]]:
        if "@" in str(value):
            raise InstallError("unrendered_template")
        if str(value).startswith("/"):
            require_internal(P(value))
    return text


def sha256(path: P) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--import-from", help="copy existing ciphertexts and sidecars from this directory")
    a = parser.parse_args(argv)
    home = P.home()
    base = home / ".osborn/brain-cloud-backup"
    require_internal(base)
    for needed in ("recipient-key.pem", "recipient-cert.pem"):
        if not (base / needed).is_file():
            raise InstallError(f"missing_{needed}")
    bin_dir, exports = base / "bin", base / "exports"
    for d in (base, bin_dir, exports):
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(d, 0o700)
    built = subprocess.run(["bun", "build", str(HERE / "backup-verifier.ts"), "--target=bun",
                            "--outfile", str(bin_dir / "backup-verifier.js")], capture_output=True, text=True, timeout=300)
    if built.returncode != 0:
        raise InstallError("bundle_failed")
    shutil.copyfile(HERE / "backup_pull.py", bin_dir / "backup_pull.py")
    for f in (bin_dir / "backup-verifier.js", bin_dir / "backup_pull.py"):
        os.chmod(f, 0o600)
    imported = []
    if a.import_from:
        for f in sorted(P(a.import_from).iterdir()):
            if f.suffix in (".cms", ".json") and f.name.startswith("brain-") and not (exports / f.name).exists():
                shutil.copyfile(f, exports / f.name)
                os.chmod(exports / f.name, 0o600)
                imported.append(f.name)
    plist = home / "Library/LaunchAgents" / f"{LABEL}.plist"
    plist.write_text(render_plist((REPO / "ops/launchd" / f"{LABEL}.plist.in").read_text(), home))
    os.chmod(plist, 0o644)
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True)
    loaded = subprocess.run(["launchctl", "bootstrap", domain, str(plist)], capture_output=True, text=True)
    if loaded.returncode != 0:
        raise InstallError("launchctl_bootstrap_failed")
    print(json.dumps({"status": "installed", "label": LABEL, "imported": imported,
                      "backup_pull.py": sha256(bin_dir / "backup_pull.py")[:16],
                      "backup-verifier.js": sha256(bin_dir / "backup-verifier.js")[:16]}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except InstallError as refusal:
        print(json.dumps({"status": "refused", "error": refusal.args[0]}))
        sys.exit(2)
