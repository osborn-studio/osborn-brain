import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// The ledger ingress guards are Python run as root on the Daoplatform host; their synthetic
// unit tests never read a real Caddy config. Shell scripts are syntax-checked only.
for (const dir of ["ops/deletion-ledger/https", "ops/deletion-ledger/personal"]) {
  test(`${dir} guard unit tests`, () => {
    const r = spawnSync("python3", ["-m", "unittest", "discover", "-s", dir, "-p", "test_*.py"], {
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
  });
}

test("personal ledger shell scripts parse", () => {
  for (const file of ["restore-firewall.sh", "install-config.sh"]) {
    const r = spawnSync("bash", ["-n", `ops/deletion-ledger/personal/${file}`], {
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
  }
});
