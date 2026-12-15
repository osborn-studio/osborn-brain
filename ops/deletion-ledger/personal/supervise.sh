#!/usr/bin/env bash
# systemd supervisor for the personal ledger (brain-ledger.service). Each (re)start first restores
# the owned firewall state, which does not survive a reboot (recreating exactly what
# ../https/prepare-network.sh installed; refusing a partial state; never flushing shared rules),
# then runs the guarded start.sh and blocks until the container exits, so systemd restarts it.
# Docker's own restart policy stays "no": it would start the API before these rules exist.
set -euo pipefail
[[ $(uname -s) == Linux && $(id -u) == 0 ]]
S=/var/lib/brain-ledger-rehearsal
[[ $(docker network inspect brain-ledger-rehearsal --format '{{index .Labels "osborn.owner"}}') == brain-ledger-rehearsal ]]
present=0; total=0
probe() { total=$((total + 1)); if "$@" >/dev/null 2>&1; then present=$((present + 1)); fi; }
probe nft list table bridge brain_ledger_rehearsal
probe iptables -S BRAIN_LEDGER_OUT
probe iptables -S BRAIN_LEDGER_IN
probe iptables -C DOCKER-USER -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
probe iptables -C DOCKER-USER -d 172.30.77.2/32 -j BRAIN_LEDGER_IN
probe iptables -C INPUT -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
probe iptables -C OUTPUT -d 172.30.77.2/32 -j REJECT
probe iptables -C OUTPUT -o br-brain-ledger -s 172.30.77.1/32 -d 172.30.77.2/32 -p tcp --sport 5432 -m conntrack --ctstate ESTABLISHED -j ACCEPT
if [[ $present -eq 0 ]]; then
  iptables -S DOCKER-USER >/dev/null
  nft -f "$S/bridge-approved.rules"
  iptables -N BRAIN_LEDGER_OUT
  iptables -A BRAIN_LEDGER_OUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  iptables -A BRAIN_LEDGER_OUT -d 172.30.77.1/32 -p tcp --dport 5432 -j ACCEPT
  iptables -A BRAIN_LEDGER_OUT -j REJECT
  iptables -N BRAIN_LEDGER_IN
  iptables -A BRAIN_LEDGER_IN -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  iptables -A BRAIN_LEDGER_IN -s 172.30.77.3/32 -p tcp --dport 43218 -j ACCEPT
  iptables -A BRAIN_LEDGER_IN -j REJECT
  iptables -I DOCKER-USER 1 -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
  iptables -I DOCKER-USER 1 -d 172.30.77.2/32 -j BRAIN_LEDGER_IN
  iptables -I INPUT 1 -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
  iptables -I OUTPUT 1 -d 172.30.77.2/32 -j REJECT
  # Only replies from the local TLS database may precede the host-to-API deny.
  iptables -I OUTPUT 1 -o br-brain-ledger -s 172.30.77.1/32 -d 172.30.77.2/32 -p tcp --sport 5432 -m conntrack --ctstate ESTABLISHED -j ACCEPT
elif [[ $present -ne $total ]]; then
  echo "Partial owned firewall state ($present/$total); inspect before start" >&2
  exit 1
fi
# start.sh re-verifies every owned rule exactly before starting the container.
bash /opt/brain-ledger-rehearsal/start.sh
exec docker wait brain-ledger-rehearsal-api-1
