#!/usr/bin/env bash
# Run from installed /opt/brain-ledger-rehearsal, not a source checkout.
set -euo pipefail
[[ $(uname -s) == Linux && $(id -u) == 0 ]]
iptables -C DOCKER-USER -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
iptables -C DOCKER-USER -d 172.30.77.2/32 -j BRAIN_LEDGER_IN
iptables -C INPUT -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
iptables -C OUTPUT -d 172.30.77.2/32 -j REJECT
iptables -C OUTPUT -o br-brain-ledger -s 172.30.77.1/32 -d 172.30.77.2/32 -p tcp --sport 5432 -m conntrack --ctstate ESTABLISHED -j ACCEPT
cmp /var/lib/brain-ledger-rehearsal/bridge-approved.rules <(nft -s list table bridge brain_ledger_rehearsal)
[[ $(docker network inspect brain-ledger-rehearsal --format '{{index .Labels "osborn.owner"}}') == brain-ledger-rehearsal ]]
python3 - <<'PYGUARD'
import subprocess
output=subprocess.check_output(['iptables','-S','OUTPUT'],text=True).splitlines()
reply='-A OUTPUT -s 172.30.77.1/32 -d 172.30.77.2/32 -o br-brain-ledger -p tcp -m tcp --sport 5432 -m conntrack --ctstate ESTABLISHED -j ACCEPT'
deny='-A OUTPUT -d 172.30.77.2/32 -j REJECT --reject-with icmp-port-unreachable'
if output.count(reply)!=1 or output.count(deny)!=1 or output.index(reply)>output.index(deny):
 raise RuntimeError('Ledger database reply must precede the host-to-API deny')
for chain, rule in [('BRAIN_LEDGER_OUT', '-d 172.30.77.1/32 -p tcp -m tcp --dport 5432'), ('BRAIN_LEDGER_IN', '-s 172.30.77.3/32 -p tcp -m tcp --dport 43218')]:
 expected=[f'-N {chain}', f'-A {chain} -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT', f'-A {chain} {rule} -j ACCEPT', f'-A {chain} -j REJECT --reject-with icmp-port-unreachable']
 actual=subprocess.check_output(['iptables','-S',chain],text=True).splitlines()
 if actual != expected:raise RuntimeError('Owned firewall chain drift; inspect before start')
PYGUARD
docker compose -f /opt/brain-ledger-rehearsal/compose.yaml up -d --no-build
