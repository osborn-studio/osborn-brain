#!/usr/bin/env bash
# Run from installed /opt/brain-ledger-rehearsal, not a source checkout.
set -euo pipefail
[[ $(uname -s) == Linux && $(id -u) == 0 ]]
iptables -C DOCKER-USER -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
iptables -C DOCKER-USER -d 172.30.77.2/32 -j BRAIN_LEDGER_IN
iptables -C INPUT -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
iptables -C OUTPUT -d 172.30.77.2/32 -j REJECT
cmp /var/lib/brain-ledger-rehearsal/bridge-approved.rules <(nft -s list table bridge brain_ledger_rehearsal)
[[ $(docker network inspect brain-ledger-rehearsal --format '{{index .Labels "osborn.owner"}}') == brain-ledger-rehearsal ]]
python3 - <<'PYGUARD'
import subprocess
for chain, rule in [('BRAIN_LEDGER_OUT', '-d 10.60.2.10/32 -p tcp -m tcp --dport 5432'), ('BRAIN_LEDGER_IN', '-s 172.30.77.3/32 -p tcp -m tcp --dport 43218')]:
 expected=[f'-N {chain}', f'-A {chain} -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT', f'-A {chain} {rule} -j ACCEPT', f'-A {chain} -j REJECT --reject-with icmp-port-unreachable']
 actual=subprocess.check_output(['iptables','-S',chain],text=True).splitlines()
 if actual != expected:raise RuntimeError('Owned firewall chain drift; inspect before start')
PYGUARD
docker compose -f /opt/brain-ledger-rehearsal/compose.yaml up -d --no-build
