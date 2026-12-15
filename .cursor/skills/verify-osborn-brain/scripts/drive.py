#!/usr/bin/env python3
"""Drive the verification of OSBORN Brain. Needs a launched stack (launch.sh) inside the no-network namespace.

usage: drive.py [feature ...]   features: console cli repo-gates repo-evals ledger blocked   (default: all)
Every check ends as PASS, FAIL or BLOCKED. BLOCKED = needs an external credential, service, tool or host path.
Evidence: $VERIFY_ROOT/evidence/<stamp>-<feature>/{summary.json, logs, screenshots}.
"""
import json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request, urllib.error
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
CACHE = Path(os.environ.get("VERIFY_CACHE") or Path.home() / ".cache/verify-osborn-brain")
ROOT = Path(os.environ.get("VERIFY_ROOT") or "/tmp/verify-osborn-brain")
RUN = ROOT / "run"
PORT = int(os.environ.get("VERIFY_PORT", "43128"))
BASE = f"http://127.0.0.1:{PORT}"
BUN_DIR = CACHE / "bunbin"
PG_BIN_DIR = CACHE / "pgbin"
SYNTH_NOTE = "验证用的一条笔记：合成数据"
EXPECTED_FEATURES = ["console", "cli", "repo-gates", "repo-evals", "ledger", "blocked"]


def clean_env(**extra):
    """A minimal environment: no provider key, no token, throwaway HOME (so repo scripts never read the real ~/.gbrain)."""
    home = RUN / "home"; home.mkdir(parents=True, exist_ok=True)
    tmp = RUN / "tmp"; tmp.mkdir(parents=True, exist_ok=True)
    env = {"PATH": f"{BUN_DIR}:/usr/local/bin:/usr/bin:/bin", "HOME": str(home), "TMPDIR": str(tmp), "LANG": "C.UTF-8"}
    env.update(extra)
    return env


class Report:
    def __init__(self, feature):
        self.feature = feature
        self.dir = ROOT / "evidence" / f"{datetime.now():%Y%m%d-%H%M%S}-{feature}"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.checks = []

    def check(self, name, status, detail=""):
        if not isinstance(status, str):
            status = "PASS" if status else "FAIL"
        self.checks.append({"check": name, "status": status, "detail": str(detail)[:600]})
        print(f"{status:7} {self.feature}: {name}" + (f" -- {str(detail)[:200]}" if status != "PASS" and detail else ""), flush=True)

    def finish(self):
        counts = {k: sum(c["status"] == k for c in self.checks) for k in ("PASS", "FAIL", "BLOCKED")}
        head = subprocess.run(["git", "-C", str(REPO), "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
        (self.dir / "summary.json").write_text(json.dumps({"feature": self.feature, "head": head, "base": BASE, "counts": counts, "checks": self.checks}, ensure_ascii=False, indent=1))
        return counts


def run(cmd, report, name, env=None, timeout=600, cwd=REPO):
    """Run a command, save its full log in the evidence dir, return (rc, text)."""
    log = report.dir / (re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_")[:80] + ".log")
    try:
        p = subprocess.run(cmd, cwd=cwd, env=env or clean_env(), capture_output=True, text=True, timeout=timeout)
        rc, text = p.returncode, p.stdout + p.stderr
    except subprocess.TimeoutExpired as e:
        rc, text = 124, f"TIMEOUT after {timeout}s\n{(e.stdout or b'')[-2000:]!r}"
    log.write_text(text)
    return rc, text


def http(path, method="GET", host=None, data=None, headers=None):
    req = urllib.request.Request(BASE + path, method=method, data=data, headers=dict(headers or {}))
    if host:
        req.add_header("Host", host)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, dict(r.headers), r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode("utf-8", "replace")


def json_tail(text):
    i = text.find("{\n") if "{\n" in text else text.find("{")
    return json.loads(text[i:text.rfind("}") + 1])


# ---------------------------------------------------------------- console
def f_console(r):
    from playwright.sync_api import sync_playwright
    st, h, body = http("/api/health")
    health = json.loads(body)
    r.check("GET /api/health: 200, mode 首版开发中, read_only true", st == 200 and health.get("mode") == "首版开发中" and health.get("read_only") is True, body[:200])
    r.check("health: runtime dir available, source dir available, provider not_checked (nothing probed)",
            health["runtime"]["state"] == "available" and health["source"]["state"] == "available" and health["provider"]["state"] == "not_checked", json.dumps({k: health[k]["state"] for k in ("runtime", "source", "provider")}))
    with sync_playwright() as p:
        b = p.chromium.launch()
        pg = b.new_page()
        errors = []
        pg.on("pageerror", lambda e: errors.append(str(e)))
        resp = pg.goto(BASE + "/")
        pg.wait_for_load_state("networkidle")
        pg.screenshot(path=str(r.dir / "console-home.png"), full_page=True)
        text = pg.locator("body").inner_text()
        r.check("browser: / loads (200) with title OSBORN Brain · 本地控制台", resp.status == 200 and "OSBORN Brain" in pg.title() and "本地控制台" in pg.title(), pg.title())
        r.check("browser: page states the 首版开发中 (dev preview) mode", "首版开发中" in text, text[:200].replace("\n", " | "))
        r.check("browser: no uncaught page error", not errors, errors)
        cookies = {c["name"]: c for c in pg.context.cookies()}
        r.check("browser: session cookie osborn_session is HttpOnly + SameSite=Strict", "osborn_session" in cookies and cookies["osborn_session"]["httpOnly"] and cookies["osborn_session"]["sameSite"] == "Strict", json.dumps(cookies.get("osborn_session", {})))
        b.close()
    st, hd, _ = http("/")
    csp = hd.get("Content-Security-Policy", "")
    r.check("security headers: CSP default-src 'none', nosniff, X-Frame-Options DENY, no-store", "default-src 'none'" in csp and hd.get("X-Content-Type-Options") == "nosniff" and hd.get("X-Frame-Options") == "DENY" and hd.get("Cache-Control") == "no-store", str(hd)[:300])
    st, _, _ = http("/api/health", host="evil.test")
    r.check("a foreign Host header is refused with 403 (invalid_host)", st == 403, st)
    st, _, _ = http("/", method="POST", data=b"{}")
    r.check("POST / is refused with 405", st == 405, st)
    st, hd, _ = http("/assets/console.js")
    r.check("GET /assets/console.js is served as javascript", st == 200 and "javascript" in hd.get("Content-Type", ""), st)
    st, _, body = http("/api/jobs")
    r.check("control API without a session is 401, not data", st == 401, f"{st} {body[:100]}")
    st, _, _ = http("/?x=1")
    r.check("a query string on / is rejected (404)", st == 404, st)


# ---------------------------------------------------------------- cli
def f_cli(r):
    (RUN / "tmp").mkdir(parents=True, exist_ok=True)
    rt = Path(tempfile.mkdtemp(prefix="cli-", dir=RUN / "tmp"))
    brain = ["bun", "src/cli/brain.ts"]
    rc, out = run(brain + ["--help"], r, "brain help")
    r.check("brain --help lists capture/doctor/timeline/today", rc == 0 and all(w in out for w in ("capture", "doctor", "timeline", "today")), out[:120])
    rc, out = run(brain + ["capture", "--text", SYNTH_NOTE, "--title", "合成笔记", "--runtime-dir", str(rt), "--json"], r, "capture")
    cap = json.loads(out.strip().splitlines()[-1]) if rc == 0 else {}
    note = rt / "markdown" / cap.get("path", "missing")
    r.check("capture: status captured, internal, cnt_ id", rc == 0 and cap.get("status") == "captured" and cap.get("sensitivity") == "internal" and str(cap.get("canonical_id", "")).startswith("cnt_"), out[-300:])
    r.check("capture side effects: markdown note written with the text; ledger.sqlite and registry.sqlite exist", note.is_file() and SYNTH_NOTE in note.read_text() and (rt / "ledger.sqlite").is_file() and (rt / "registry.sqlite").is_file(), str(note))
    rc, out = run(brain + ["capture", "--text", SYNTH_NOTE, "--title", "合成笔记", "--runtime-dir", str(rt), "--json"], r, "capture again")
    again = json.loads(out.strip().splitlines()[-1]) if rc == 0 else {}
    r.check("capture is idempotent: same text -> status duplicate, same canonical_id, same event offset", again.get("status") == "duplicate" and again.get("canonical_id") == cap.get("canonical_id") and again.get("source_event_offset") == cap.get("source_event_offset"), out[-300:])
    rc, out = run(brain + ["capture", "--text", "x", "--sensitivity", "public", "--runtime-dir", str(rt), "--json"], r, "capture public")
    r.check("capture --sensitivity public is rejected (exit 2, invalid_sensitivity)", rc == 2 and "invalid_sensitivity" in out, out[-200:])
    rc, out = run(brain + ["capture", "--text", "x", "--runtime-dir", "relative/path", "--json"], r, "capture relative dir")
    r.check("capture with a relative runtime dir is rejected (exit 2)", rc == 2 and "invalid_runtime_directory" in out, out[-200:])
    rc, out = run(brain + ["doctor", "--runtime-dir", str(rt), "--gbrain-upstream", str(REPO / "vendor/gbrain"), "--json"], r, "doctor")
    try:
        d = json_tail(out)
    except Exception:
        d = {}
    r.check("doctor on a capture-only runtime: ledger ok at offset 2, status red because no projection exists (exit 1, issues projection_disconnected + engine_disconnected)",
            rc == 1 and d.get("event_ledger_state") == "ok" and d.get("event_offset") == 2 and d.get("status") == "red" and set(d.get("issues", [])) == {"projection_disconnected", "engine_disconnected"}, out[-300:])
    rc, out = run(brain + ["timeline", "--runtime-dir", str(rt), "--canonical-id", cap.get("canonical_id", "cnt_x"), "--predicate", "project.scope", "--as-of", "2026-12-08T00:00:00Z", "--rebuild", "--json"], r, "timeline")
    try:
        t = json_tail(out)
    except Exception:
        t = {}
    r.check("timeline --rebuild: schema osborn-timeline-v1, state empty, projection_offset == ledger offset 2, a gap is stated", rc == 0 and t.get("schema_version") == "osborn-timeline-v1" and t.get("state") == "empty" and t.get("projection_offset") == 2 and t.get("gaps"), out[-300:])
    shutil.rmtree(rt, ignore_errors=True)


# ---------------------------------------------------------------- repo gates (CI job `runtime` / verify:linux)
def counts_from_bun(text):
    m = {k: re.search(rf"^\s*(\d+) {k}$", text, re.M) for k in ("pass", "fail", "skip")}
    return {k: int(v.group(1)) if v else 0 for k, v in m.items()}


def f_repo_gates(r):
    for name, cmd, ok_re in [
        ("bun run lint (biome)", ["bun", "run", "lint"], r"Checked \d+ files"),
        ("bun run typecheck (tsc --noEmit)", ["bun", "run", "typecheck"], None),
        ("bun run docs:lint", ["bun", "run", "docs:lint"], r"Documentation checks passed"),
        ("bun run security:surface", ["bun", "run", "security:surface"], r'"ok":true'),
    ]:
        rc, out = run(cmd, r, name, timeout=900)
        r.check(name, rc == 0 and (ok_re is None or re.search(ok_re, out)), out[-300:])
    # PGUSER=postgres: with the stand-in PG up on 55439 the repo's real-PostgreSQL suites run instead of skipping, and they need that role.
    rc, out = run(["bun", "run", "test:linux"], r, "bun run test:linux", env=clean_env(PGUSER="postgres"), timeout=1500)
    c = counts_from_bun(out)
    r.check(f"bun run test:linux (the CI Linux job's test step): {c['pass']} pass, {c['skip']} skip, {c['fail']} fail", rc == 0 and c["fail"] == 0 and c["pass"] > 1000, "\n".join(l for l in out.splitlines() if l.startswith("(fail)"))[:500])
    r.check("tests/ops/local-console-install.test.ts and tests/ops/packaged-cli.test.ts (macOS installer / packaged CLI)", "BLOCKED", "excluded by verify:linux in CI as well; they need macOS launchd / packaging")


# ---------------------------------------------------------------- repo evals (gbrain engine, regression and canaries)
def f_repo_evals(r):
    up = str(REPO / "vendor/gbrain")
    rc, out = run(["bun", "run", "regression:p1"], r, "regression p1", timeout=600)
    try:
        j = json_tail(out)
    except Exception:
        j = {}
    dev, held = j.get("dev", {}), j.get("heldout", {})
    r.check(f"regression:p1: status PASS, dev {dev.get('passed')}/{dev.get('question_count')}, heldout {held.get('passed')}/{held.get('question_count')}, 0 cloud calls, 0 secret disclosures",
            rc == 0 and j.get("status") == "PASS" and dev.get("failed") == 0 and held.get("failed") == 0 and dev.get("question_count", 0) > 0 and j.get("security", {}).get("cloud_calls") == 0 and j.get("security", {}).get("secret_disclosures") == 0, out[-300:])
    rc, out = run(["bun", "run", "smoke:p0"], r, "smoke p0", timeout=900)
    try:
        j = json_tail(out)
    except Exception:
        j = {}
    r.check(f"smoke:p0 against the frozen gbrain (isolated home): {j.get('summary', {}).get('passed')} passed / {j.get('summary', {}).get('failed')} failed", rc == 0 and j.get("summary", {}).get("failed") == 0 and j.get("summary", {}).get("passed", 0) > 0, out[-300:])
    rc, out = run(["bun", "run", "canary:schema-pack", "--upstream", up], r, "canary schema-pack", timeout=900)
    try:
        j = json_tail(out)
    except Exception:
        j = {}
    r.check("canary:schema-pack --upstream vendor/gbrain", rc == 0 and j.get("status", "PASS") in ("PASS", "ok") and not j.get("failure_reasons"), out[-300:])
    rc, out = run(["bun", "run", "canary:security", "--upstream", up], r, "canary security", timeout=900)
    try:
        j = json_tail(out)
    except Exception:
        j = {}
    iso = j.get("isolation", {})
    only_host = (j.get("failure_reasons") == ["isolation_changed"] and iso.get("upstream_unchanged") is True and iso.get("global_config_unchanged") is False and iso.get("attachment_unchanged") is False
                 and not (Path(os.environ.get("HOME", "")) / ".gbrain/config.json").exists())
    if rc == 0 and j.get("status") == "PASS":
        r.check("canary:security (deletion, provider gate, prompt injection, isolation)", "PASS")
    elif only_host:
        r.check("canary:security", "BLOCKED", "scripts/run-security-canary.ts hashes the author's ~/.gbrain/config.json and a ~/.codex/attachments/... file before/after and fails 'isolation_changed' when they are missing; every other section (deletion, provider_gate, prompt_injection, upstream_unchanged) reported fine")
    else:
        r.check("canary:security", "FAIL", out[-400:])


# ---------------------------------------------------------------- ledger (CI jobs deletion-ledger, managed-ledger)
def f_ledger(r):
    env = clean_env(PGUSER="postgres", LEDGER_REAL_REQUIRED="1")
    rc, out = run(["bun", "run", "scripts/verify-deletion-ledger.ts"], r, "verify-deletion-ledger", env=env, timeout=600)
    r.check("scripts/verify-deletion-ledger.ts against PostgreSQL 17 on 55439 (real psql install of schema.sql, roles, tombstones)", rc == 0, out[-300:])
    rc, out = run(["bun", "test", "tests/security/ledger-real.test.ts", "tests/deletion-ledger/tombstone-chain.test.ts"], r, "ledger real tests", env=env, timeout=900)
    c = counts_from_bun(out)
    skipped = re.findall(r"^\(skip\) (.*)$", out, re.M)
    pa_only = all("PA" in s for s in skipped)
    r.check(f"real HTTP ledger server + PG 17 driven by the Brain client, tombstone chain: {c['pass']} pass, {c['fail']} fail (LEDGER_REAL_REQUIRED=1)", rc == 0 and c["fail"] == 0 and c["pass"] > 0 and pa_only, out[-300:])
    if skipped:
        r.check("PA/Brain tombstone hash and namespace agreement (2 tests)", "BLOCKED", "skipped by the repo unless PA_READING_TEST_WORKSPACE points at a PA checkout; another repo is out of scope for this skill")
    env2 = clean_env(BRAIN_TEST_PG_BIN=str(PG_BIN_DIR))
    rc, out = run(["python3", "scripts/verify-managed-ledger.py"], r, "verify-managed-ledger", env=env2, timeout=900)
    r.check("scripts/verify-managed-ledger.py: primary, physical standby, promotion, rebuild from a base backup (PG 17)", rc == 0, out[-400:])


BLOCKED = [
    ("Real provider runs (Claude CLI / DeepSeek API), the production runtime `brain-local-runtime serve` and the full reading workbench", "need provider credentials, a real runtime config and the pinned private Curator package on a configured host; tests/local-console/runtime*.test.ts cover composition with a synthetic transport (repo-gates)"),
    ("IMA inbox producer, Mac mini collector, launchd installer, packaged CLI", "need the user's IMA snapshots and macOS"),
    ("PA machine channel to a live PA, Telegram callbacks (`brain today receipts`/`deliver --send`)", "need PA/Telegram credentials and network"),
    ("cloud-install CI job (scripts/verify-cloud-install.py: root, systemd host, 20 GB disk, packaged release)", "needs sudo/root on a synthetic host; this run is rootless in a user namespace"),
    ("canary:postgres-ledger and run-gbrain-docker-postgres-canary", "need a docker daemon; rootless docker is not running and a root dockerd must not be started"),
    ("Tencent Cloud / Daoplatform deployment, TLS tunnel (scripts/cloud-console-tunnel.sh), probe-deployment-host", "need the real hosts"),
    ("`bun audit` / dependency advisories", "needs the npm registry; the session runs offline"),
]


def f_blocked(r):
    for name, why in BLOCKED:
        r.check(name, "BLOCKED", why)


FEATURES = {"console": f_console, "cli": f_cli, "repo-gates": f_repo_gates, "repo-evals": f_repo_evals, "ledger": f_ledger, "blocked": f_blocked}


def main(argv):
    names = argv or EXPECTED_FEATURES
    unknown = [n for n in names if n not in FEATURES]
    if unknown:
        sys.exit(f"unknown feature(s) {unknown}; choose from {list(FEATURES)}")
    total = {"PASS": 0, "FAIL": 0, "BLOCKED": 0}
    for n in names:
        r = Report(n)
        t0 = time.time()
        try:
            FEATURES[n](r)
        except Exception as e:  # a crashed driver is a FAIL, never a silent pass
            r.check("driver crashed", "FAIL", repr(e))
        c = r.finish()
        print(f"== {n}: {c} in {time.time() - t0:.0f}s -> {r.dir}", flush=True)
        for k in total:
            total[k] += c[k]
    print(f"TOTAL {total}")
    return 1 if total["FAIL"] or total["BLOCKED"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
