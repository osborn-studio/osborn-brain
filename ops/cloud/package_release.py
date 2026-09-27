#!/usr/bin/env python3
"""Package a built Brain release plus the cloud deployment files for install_release.py.

  python3 ops/cloud/package_release.py --release <built release dir> --release-id <id> --out <file.tar.gz>

The release directory comes from `bun run ops/local-console/cli.ts build`. The archive
is deterministic (sorted entries, uid/gid 0, mtime 0, normalized modes) and contains
only `release/` and `cloud/`. Links, special files and macOS metadata (`._*`,
`.DS_Store`) are refused rather than skipped, so a release built on a filesystem
that leaks metadata fails loudly. The release is verified with the repository's
validateRelease before anything is written.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import importlib.util
import io
import json
import os
import pathlib
import stat
import subprocess
import sys
import tarfile

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent.parent


class PackageError(Exception):
    """A refusal with a stable code."""


def _cloud_files() -> tuple[str, ...]:
    spec = importlib.util.spec_from_file_location("install_release", HERE / "install_release.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.CLOUD_FILES


def _entry(name: str, mode: int, size: int = 0, directory: bool = False) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name)
    info.type = tarfile.DIRTYPE if directory else tarfile.REGTYPE
    info.mode = mode
    info.size = size
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    info.mtime = 0
    return info


def _release_entries(release: pathlib.Path) -> list[tuple[str, pathlib.Path | None]]:
    entries: list[tuple[str, pathlib.Path | None]] = [("release", None)]
    for dirpath, dirnames, filenames in os.walk(release):
        dirnames.sort()
        base = pathlib.Path(dirpath)
        for name in sorted(dirnames + filenames):
            path = base / name
            if name.startswith("._") or name == ".DS_Store":
                raise PackageError("release_member_metadata")
            info = path.lstat()
            rel = "release/" + path.relative_to(release).as_posix()
            if stat.S_ISDIR(info.st_mode):
                entries.append((rel, None))
            elif stat.S_ISREG(info.st_mode):
                entries.append((rel, path))
            else:
                raise PackageError("release_member_type")
    return sorted(entries)


def verify_with_bun(release: pathlib.Path, release_id: str) -> None:
    code = (
        f'import {{validateRelease}} from "{REPO}/ops/local-console/release.ts";'
        f'const r=validateRelease({json.dumps(str(release))},{json.dumps(release_id)});'
        f'if(r.id!=={json.dumps(release_id)})throw new Error("release_mismatch");console.log("release_verified")'
    )
    result = subprocess.run(["bun", "--no-env-file", "-e", code], capture_output=True, text=True, timeout=120)
    if result.returncode != 0 or result.stdout.strip() != "release_verified":
        raise PackageError("release_not_verified")


def build_archive(release: pathlib.Path, release_id: str, out: pathlib.Path, verify=verify_with_bun) -> dict:
    if len(release_id) != 64 or any(c not in "0123456789abcdef" for c in release_id):
        raise PackageError("invalid_release_id")
    if out.exists() or out.is_symlink():
        raise PackageError("archive_exists")
    if not release.is_dir() or release.is_symlink():
        raise PackageError("release_dir")
    entries = _release_entries(release)
    verify(release, release_id)
    cloud = _cloud_files()
    dirs = sorted({"cloud", *("cloud/" + str(pathlib.PurePosixPath(f).parent) for f in cloud if "/" in f)})
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for name, path in entries:
            if path is None:
                tf.addfile(_entry(name, 0o500, directory=True))
            else:
                body = path.read_bytes()
                tf.addfile(_entry(name, 0o400, len(body)), io.BytesIO(body))
        for name in dirs:
            tf.addfile(_entry(name, 0o755, directory=True))
        for name in sorted(cloud):
            body = (HERE / name).read_bytes()
            tf.addfile(_entry(f"cloud/{name}", 0o644, len(body)), io.BytesIO(body))
    packed = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=packed, mtime=0, compresslevel=9) as gz:
        gz.write(raw.getvalue())
    data = packed.getvalue()
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    return {"archive": str(out), "release_id": release_id, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--release", required=True)
    parser.add_argument("--release-id", required=True)
    parser.add_argument("--out", required=True)
    a = parser.parse_args(argv)
    try:
        print(json.dumps(build_archive(pathlib.Path(a.release), a.release_id, pathlib.Path(a.out))))
    except PackageError as refusal:
        print(json.dumps({"status": "refused", "error": refusal.args[0]}))
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
