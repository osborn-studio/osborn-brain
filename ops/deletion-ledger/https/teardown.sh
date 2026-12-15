#!/usr/bin/env bash
# Restore/verify the Caddy route first. Never flush shared firewall tables.
set -euo pipefail
[[ $(uname -s) == Linux && $(id -u) == 0 ]]
if grep -q '/v1/deletion-ledger' /home/ubuntu/daoplatform-public-portal/Caddyfile; then
  echo 'Restore and verify original ingress before teardown' >&2; exit 1
fi
[[ -e /var/lib/brain-ledger-rehearsal/firewall-before.rules ]]
if docker container inspect brain-ledger-rehearsal-api-1 >/dev/null 2>&1; then
  [[ $(docker inspect brain-ledger-rehearsal-api-1 --format '{{index .Config.Labels "com.docker.compose.project"}}') == brain-ledger-rehearsal ]]
  docker compose -f /opt/brain-ledger-rehearsal/compose.yaml down
fi
if docker network inspect brain-ledger-rehearsal >/dev/null 2>&1; then
  [[ $(docker network inspect brain-ledger-rehearsal --format '{{index .Labels "osborn.owner"}}') == brain-ledger-rehearsal ]]
  if docker inspect daoplatform-public-portal-caddy-1 --format '{{json .NetworkSettings.Networks}}' | grep -q 'brain-ledger-rehearsal'; then
    docker network disconnect brain-ledger-rehearsal daoplatform-public-portal-caddy-1
  fi
  docker network rm brain-ledger-rehearsal
fi
if nft list table bridge brain_ledger_rehearsal >/dev/null 2>&1; then nft delete table bridge brain_ledger_rehearsal; fi
for chain in DOCKER-USER INPUT; do
  if iptables -C "$chain" -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT 2>/dev/null; then iptables -D "$chain" -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT; fi
done
if iptables -C DOCKER-USER -d 172.30.77.2/32 -j BRAIN_LEDGER_IN 2>/dev/null; then iptables -D DOCKER-USER -d 172.30.77.2/32 -j BRAIN_LEDGER_IN; fi
if iptables -C OUTPUT -o br-brain-ledger -s 172.30.77.1/32 -d 172.30.77.2/32 -p tcp --sport 5432 -m conntrack --ctstate ESTABLISHED -j ACCEPT 2>/dev/null; then iptables -D OUTPUT -o br-brain-ledger -s 172.30.77.1/32 -d 172.30.77.2/32 -p tcp --sport 5432 -m conntrack --ctstate ESTABLISHED -j ACCEPT; fi
if iptables -C OUTPUT -d 172.30.77.2/32 -j REJECT 2>/dev/null; then iptables -D OUTPUT -d 172.30.77.2/32 -j REJECT; fi
for chain in BRAIN_LEDGER_IN BRAIN_LEDGER_OUT; do
  if iptables -S "$chain" >/dev/null 2>&1; then
    if iptables -S | grep -q -- "-j $chain"; then echo 'Unexpected external chain reference' >&2; exit 1; fi
    iptables -F "$chain"; iptables -X "$chain"
  fi
done
