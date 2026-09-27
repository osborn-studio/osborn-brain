// Bundled with `bun build --target=bun` and installed outside the repository for the Mac's daily
// backup pull (launchd cannot read the external SSD under macOS TCC). Only Brain's verifyBackup.
import { BackupError, verifyBackup } from "../../src/local-console/backup.ts";

const [command, manifest, ...rest] = process.argv.slice(2);
if (command !== "verify" || !manifest || rest.length > 0) {
  console.log(
    JSON.stringify({ status: "refused", error: "usage: backup-verifier verify <manifest.json>" }),
  );
  process.exit(2);
}
try {
  console.log(JSON.stringify(verifyBackup(manifest)));
} catch (error) {
  const code = error instanceof BackupError ? error.code : "verify_failed";
  console.log(JSON.stringify({ status: "refused", error: code }));
  process.exit(1);
}
