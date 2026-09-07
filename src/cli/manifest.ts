import { loadVersionManifest, redactVersionManifest } from "../config/version-manifest.ts";

const manifestPath = process.argv[2] ?? "config/version-manifest.json";
const manifest = await loadVersionManifest(manifestPath);

console.log(JSON.stringify(redactVersionManifest(manifest), null, 2));
