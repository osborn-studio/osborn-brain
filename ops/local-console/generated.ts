export const LABEL = "com.osborn.brain-local";
export const URL = "http://127.0.0.1:43127/";
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const xml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
export function plist(base: string) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${xml(base)}/bin/brain-local</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>30</integer>
<key>ExitTimeOut</key><integer>300</integer>
<key>ProcessType</key><string>Background</string>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(base)}/data/logs/service.stdout.log</string>
<key>StandardErrorPath</key><string>${xml(base)}/data/logs/service.stderr.log</string>
</dict></plist>\n`;
}
export function launcher(base: string, bun: string) {
  return `#!/bin/sh
set -eu
umask 077
export PATH=/usr/bin:/bin
unset BUN_OPTIONS NODE_OPTIONS NODE_PATH BUN_ENV_FILE
[ "$#" -le 1 ] || exit 64
mode=serve
if [ "$#" -eq 1 ]; then [ "$1" = check ] || exit 64; mode=check; fi
IFS= read -r release < ${quote(`${base}/current-release`)}
case "$release" in ''|*[!0-9a-f]*) exit 65;; esac
[ "\${#release}" -eq 64 ] || exit 65
cd ${quote(base)}
exec ${quote(bun)} --no-env-file ${quote(`${base}/releases/`)}"$release"/src/cli/brain-local-runtime.ts "$mode" --config ${quote(`${base}/data/config/runtime.json`)}
`;
}
export function appEntry(
  uid: number,
  launchctl: string,
  open: string,
  agentPlist?: string,
  readinessProbe?: string | null,
) {
  const target = quote(`gui/${uid}/${LABEL}`);
  const startMissing = agentPlist
    ? `${quote(launchctl)} bootstrap ${quote(`gui/${uid}`)} ${quote(agentPlist)}`
    : `${quote(launchctl)} kickstart ${target}`;
  const readiness = readinessProbe
    ? `attempt=0
until ${quote(readinessProbe)} --noproxy '*' --silent --fail --connect-timeout 1 --max-time 1 --output /dev/null ${quote(URL)}; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 20 ] || exit 69
  /bin/sleep 0.25
done
`
    : "";
  return `#!/bin/sh
set -eu
export PATH=/usr/bin:/bin
[ "$#" -eq 0 ] || exit 64
status=0
state=$(${quote(launchctl)} print ${target} 2>/dev/null) || status=$?
case "$status" in
  0) case "$state" in *'state = running'*) ;; *) ${quote(launchctl)} kickstart ${target} ;; esac ;;
  113) ${startMissing} ;;
  *) exit "$status" ;;
esac
${readiness}exec ${quote(open)} ${quote(URL)}
`;
}
export const appInfo = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.osborn.brain-local.app</string>
<key>CFBundleName</key><string>OSBORN Brain</string>
<key>CFBundleDisplayName</key><string>OSBORN Brain</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleExecutable</key><string>OSBORN Brain</string>
<key>CFBundleVersion</key><string>3</string>
<key>OSAAppletShowStartupScreen</key><false/>
<key>LSUIElement</key><true/>
</dict></plist>\n`;
