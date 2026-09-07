import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dir, "../..");

async function projectFile(relativePath: string): Promise<string> {
  return readFile(path.join(projectRoot, relativePath), "utf8");
}

describe("Today launchd operation templates", () => {
  it("schedules live delivery at 07:00 local time without an external-volume log path", async () => {
    const plist = await projectFile("ops/launchd/com.osborn.brain-today-delivery.plist");

    expect(plist).toContain("<string>com.osborn.brain-today-delivery</string>");
    expect(plist).toMatch(
      /<key>StartCalendarInterval<\/key>[\s\S]*?<key>Hour<\/key>\s*<integer>7<\/integer>[\s\S]*?<key>Minute<\/key>\s*<integer>0<\/integer>/,
    );
    expect(plist).toContain("/Users/osborn/.osborn/bin/osborn-brain-today");
    expect(plist).toContain("/Users/osborn/Library/Logs/osborn-brain/");
    expect(plist).not.toContain("<key>WorkingDirectory</key>");
  });

  it("polls callbacks every five minutes through the same internal wrapper", async () => {
    const plist = await projectFile("ops/launchd/com.osborn.brain-today-receipts.plist");

    expect(plist).toContain("<string>com.osborn.brain-today-receipts</string>");
    expect(plist).toMatch(/<key>StartInterval<\/key>\s*<integer>300<\/integer>/);
    expect(plist).toContain("<string>receipts</string>");
    expect(plist).not.toContain("StartCalendarInterval");
  });

  it("takes a daily internal-disk C-09 state backup without loading PA credentials", async () => {
    const plist = await projectFile("ops/launchd/com.osborn.brain-today-backup.plist");
    const wrapper = await projectFile("ops/bin/osborn-brain-today.sh");

    expect(plist).toContain("<string>com.osborn.brain-today-backup</string>");
    expect(plist).toContain("<string>backup</string>");
    expect(plist).toContain("<integer>20</integer>");
    expect(wrapper).toContain('if [[ "$ACTION" == "backup" ]]');
    expect(wrapper).toContain("today backup");
    expect(wrapper).toContain('--retain "$RETENTION_COUNT"');
    expect(wrapper).toContain("/Volumes/AIMATE_WORK/Developer/CodeX/Osborn-PA/apps/web/.env.local");
    expect(wrapper).not.toContain("/Developer/ClaudeCode/01_active/osborn-pa/");
    expect(wrapper.indexOf('if [[ "$ACTION" == "backup" ]]')).toBeLessThan(
      wrapper.indexOf('source "$PA_ENV_FILE"'),
    );
  });

  it("loads credentials from a protected env file and never embeds a bearer value", async () => {
    const wrapper = await projectFile("ops/bin/osborn-brain-today.sh");

    expect(wrapper).toMatch(/\[\[ -(?:n|z) "\$\{CRON_SECRET:-\}" \]\]/);
    expect(wrapper).toContain("today refresh");
    expect(wrapper).toContain("today deliver");
    expect(wrapper).toContain("--live");
    expect(wrapper).toContain("today receipts");
    expect(wrapper).not.toMatch(/[0-9]{6,}:[A-Za-z0-9_-]{20,}/);
    expect(wrapper).not.toMatch(/CRON_SECRET=["'][^$][^"']+["']/);
  });

  it("installs only the three exact labels after validating templates", async () => {
    const installer = await projectFile("ops/bin/install-osborn-brain-today-launchd.sh");

    expect(installer).toContain("plutil -lint");
    expect(installer).toContain('DELIVERY_LABEL="com.osborn.brain-today-delivery"');
    expect(installer).toContain('RECEIPT_LABEL="com.osborn.brain-today-receipts"');
    expect(installer).toContain('BACKUP_LABEL="com.osborn.brain-today-backup"');
    expect(installer).toContain("$label.plist");
    expect(installer).toMatch(/\[\[ "\$\{1:-\}" (?:==|!=) "--enable"/);
    expect(installer).toContain("curl");
    expect(installer).toContain('"401"');
    expect(installer).toContain('if [[ ! -d "$LAUNCH_AGENTS" ]]');
    expect(installer).not.toMatch(/rm\s+-rf/);
  });
});
