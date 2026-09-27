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


def bun_bundle(out: P) -> None:
    built = subprocess.run(["bun", "build", str(HERE / "backup-verifier.ts"), "--target=bun", "--outfile", str(out)],
                           capture_output=True, text=True, timeout=300)
    if built.returncode != 0:
        raise InstallError("bundle_failed")


def run_launchctl(*args: str) -> int:
    return subprocess.run(["launchctl", *args], capture_output=True, text=True).returncode


def install(home: P, import_from: P | None = None, bundle=bun_bundle, launchctl=run_launchctl) -> dict:
    base = home / ".osborn/brain-cloud-backup"
    require_internal(base)
    for needed in ("recipient-key.pem", "recipient-cert.pem"):
        if not (base / needed).is_file():
            raise InstallError(f"missing_{needed}")
    bin_dir, exports = base / "bin", base / "exports"
    for d in (base, bin_dir, exports):
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(d, 0o700)
    bundle(bin_dir / "backup-verifier.js")
    shutil.copyfile(HERE / "backup_pull.py", bin_dir / "backup_pull.py")
    for f in (bin_dir / "backup-verifier.js", bin_dir / "backup_pull.py"):
        os.chmod(f, 0o600)
    imported = []
    if import_from is not None:
        for f in sorted(import_from.iterdir()):
            if f.suffix in (".cms", ".json") and f.name.startswith("brain-") and not (exports / f.name).exists():
                shutil.copyfile(f, exports / f.name)
                os.chmod(exports / f.name, 0o600)
                imported.append(f.name)
    agents = home / "Library/LaunchAgents"
    agents.mkdir(parents=True, exist_ok=True)  # absent on a fresh account
    plist = agents / f"{LABEL}.plist"
    plist.write_text(render_plist((REPO / "ops/launchd" / f"{LABEL}.plist.in").read_text(), home))
    os.chmod(plist, 0o644)
    domain = f"gui/{os.getuid()}"
    launchctl("bootout", f"{domain}/{LABEL}")
    if launchctl("bootstrap", domain, str(plist)) != 0:
        raise InstallError("launchctl_bootstrap_failed")
    return {"status": "installed", "label": LABEL, "imported": imported,
            "backup_pull.py": sha256(bin_dir / "backup_pull.py")[:16],
            "backup-verifier.js": sha256(bin_dir / "backup-verifier.js")[:16]}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--import-from", help="copy existing ciphertexts and sidecars from this directory")
    a = parser.parse_args(argv)
    print(json.dumps(install(P.home(), P(a.import_from) if a.import_from else None)))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except InstallError as refusal:
        print(json.dumps({"status": "refused", "error": refusal.args[0]}))
        sys.exit(2)
