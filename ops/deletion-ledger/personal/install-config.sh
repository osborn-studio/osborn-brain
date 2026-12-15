#!/usr/bin/env bash
# install-config.sh <decrypted-config.json> <generation>
# Install a personal ledger runtime config ({databaseUrl, token, namespace}) and restart only the
# ledger container; the input file is removed. Then prove readiness inside the container: an
# authenticated durable `latest` at the given generation for the configured namespace.
set -euo pipefail
[[ $(uname -s) == Linux && $(id -u) == 0 && $# -eq 2 && $2 =~ ^[1-9][0-9]*$ ]]
SRC=$1 GEN=$2 D=/opt/brain-ledger-rehearsal
trap 'rm -f "$SRC"' EXIT
python3 - "$SRC" <<'PY'
import json,re,sys,urllib.parse
c=json.load(open(sys.argv[1]))
assert sorted(c)==['databaseUrl','namespace','token'], 'keys'
assert re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', c['namespace']), 'namespace'
assert len(c['token'])>=32 and c['token'].isascii() and c['token'].isprintable(), 'token'
u=urllib.parse.urlsplit(c['databaseUrl'])
assert u.scheme in ('postgres','postgresql') and u.hostname=='172.30.77.1' and u.port==5432, 'database host'
assert urllib.parse.parse_qs(u.query).get('sslmode')==['verify-full'], 'sslmode'
PY
[[ $(docker inspect brain-ledger-rehearsal-api-1 --format '{{index .Config.Labels "com.docker.compose.project"}}' 2>/dev/null || echo brain-ledger-rehearsal) == brain-ledger-rehearsal ]]
# Never race the supervisor: stop it (it stops the container) before replacing the config.
UNIT=brain-ledger.service
SUPERVISED=no
if systemctl cat "$UNIT" >/dev/null 2>&1; then SUPERVISED=yes; systemctl stop "$UNIT"; fi
docker compose -f "$D/compose.yaml" down
install -o 10001 -g 10001 -m 0400 "$SRC" "$D/secrets/ledger.json.next"
mv -f "$D/secrets/ledger.json.next" "$D/secrets/ledger.json"
if [[ $SUPERVISED == yes ]]; then
  systemctl start "$UNIT"
  for i in $(seq 1 30); do [[ $(docker inspect -f '{{.State.Running}}' brain-ledger-rehearsal-api-1 2>/dev/null) == true ]] && break; sleep 1; done
else
  bash "$D/start.sh"
fi
for i in $(seq 1 20); do
  if docker exec -e GEN="$GEN" brain-ledger-rehearsal-api-1 bun -e '
const c=await Bun.file("/run/secrets/ledger.json").json(); const gen=Number(process.env.GEN);
const r=await fetch("http://127.0.0.1:43218/v1/deletion-ledger",{method:"POST",
headers:{Authorization:"Bearer "+c.token,"Content-Type":"application/json"},
body:JSON.stringify({protocol:"brain-deletion-ledger/1",action:"latest",subject:"0".repeat(64),namespace_id:c.namespace,runtime_generation:gen}),signal:AbortSignal.timeout(5000)});
const d=await r.json().catch(()=>({}));
if(r.status!==200||d.durable!==true||d.runtime_generation!==gen||d.namespace_id!==c.namespace||!d.receipt)process.exit(1);
console.log("ready");' 2>/dev/null | grep -qx ready; then echo '{"ledger_config_installed":true,"ready":true}'; exit 0; fi
  sleep 1
done
echo '{"ledger_config_installed":true,"ready":false}' >&2; exit 1
