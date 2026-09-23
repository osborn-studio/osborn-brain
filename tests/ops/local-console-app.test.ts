import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { appEntry, appInfo } from "../../ops/local-console/generated.ts";
import { temporaryDirectory } from "../fixtures/temporary-directory.ts";

test("native App explicitly disables the AppleScript startup Run dialog", () => {
  expect(appInfo).toMatch(/<key>OSAAppletShowStartupScreen<\/key>\s*<false\s*\/>/);
});

test("App waits for a cold local server before opening its page", () => {
  const root = temporaryDirectory("brain-app-readiness-");
  try {
    const script = (name: string, content: string) => {
      const file = `${root}/${name}`;
      writeFileSync(file, `#!/bin/sh\n${content}\n`, { mode: 0o700 });
      return file;
    };
    const service = script("launchctl", "printf 'state = running\\n'");
    const probe = script(
      "probe",
      `[ "$*" != '' ] || exit 99\nif [ ! -f '${root}/ready' ]; then touch '${root}/ready'; exit 7; fi\nprintf 'ready\\n' >> '${root}/sequence'`,
    );
    const open = script("open", `printf 'open\\n' >> '${root}/sequence'`);
    const entry = `${root}/entry`;
    writeFileSync(entry, appEntry(501, service, open, undefined, probe), { mode: 0o700 });
    expect(Bun.spawnSync([entry]).exitCode).toBe(0);
    expect(readFileSync(`${root}/sequence`, "utf8")).toBe("ready\nopen\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("App reports an unavailable server without opening a broken page", () => {
  const root = temporaryDirectory("brain-app-unavailable-");
  try {
    const service = `${root}/launchctl`,
      probe = `${root}/probe`,
      open = `${root}/open`,
      entry = `${root}/entry`;
    writeFileSync(service, "#!/bin/sh\nprintf 'state = running\\n'\n", { mode: 0o700 });
    writeFileSync(probe, "#!/bin/sh\nexit 7\n", { mode: 0o700 });
    writeFileSync(open, `#!/bin/sh\ntouch '${root}/opened'\n`, { mode: 0o700 });
    writeFileSync(entry, appEntry(501, service, open, undefined, probe), { mode: 0o700 });
    expect(Bun.spawnSync([entry], { timeout: 15000 }).exitCode).toBe(69);
    expect(existsSync(`${root}/opened`)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
