#!/usr/bin/env bash
# Synthetic deployment only, run as root on inspected Daoplatform. No shared rule flushes.
set -euo pipefail
[[ $(uname -s) == Linux && $(id -u) == 0 ]]
command -v nft >/dev/null
if nft list table bridge brain_ledger_rehearsal >/dev/null 2>&1; then echo "Owned bridge filter exists" >&2; exit 1; fi
nft -c -f "$(dirname "$0")/bridge.nft"
iptables -S DOCKER-USER >/dev/null
iptables -S FORWARD | grep -Fx -- "-A FORWARD -j DOCKER-USER" >/dev/null
iptables -V
docker version --format '{{.Server.Version}}'
if docker network inspect brain-ledger-rehearsal >/dev/null 2>&1; then echo "Owned network already exists; inspect before resume" >&2; exit 1; fi
if iptables -S BRAIN_LEDGER_OUT >/dev/null 2>&1; then echo "Owned egress chain exists" >&2; exit 1; fi
if iptables -S BRAIN_LEDGER_IN >/dev/null 2>&1; then echo "Owned ingress chain exists" >&2; exit 1; fi
python3 - <<'PY'
import ipaddress,json,subprocess
wanted=ipaddress.ip_network('172.30.77.0/29')
for r in json.loads(subprocess.check_output(['ip','-j','-4','route'])):
 if r.get('dst','default')!='default':
  if wanted.overlaps(ipaddress.ip_network(r['dst'],strict=False)):raise RuntimeError('route overlap')
for n in subprocess.check_output(['docker','network','ls','-q']).decode().split():
 for c in json.loads(subprocess.check_output(['docker','network','inspect',n]))[0]['IPAM'].get('Config',[]) or []:
  v=ipaddress.ip_network(c['Subnet'])
  if v.version==4 and wanted.overlaps(v):raise RuntimeError('Docker subnet overlap')
PY
# Snapshot before changes. If interrupted, inspect this owned state; do not blindly rerun.
[[ ! -e /var/lib/brain-ledger-rehearsal/firewall-before.rules ]]
install -d -m 700 /var/lib/brain-ledger-rehearsal
iptables-save > /var/lib/brain-ledger-rehearsal/firewall-before.rules
chmod 600 /var/lib/brain-ledger-rehearsal/firewall-before.rules
nft -f "$(dirname "$0")/bridge.nft"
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
docker network create --driver bridge --subnet 172.30.77.0/29 --gateway 172.30.77.1 \
  --opt com.docker.network.bridge.name=br-brain-ledger \
  --label osborn.owner=brain-ledger-rehearsal brain-ledger-rehearsal
ip link show br-brain-ledger >/dev/null
iptables -C DOCKER-USER -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
iptables -C DOCKER-USER -d 172.30.77.2/32 -j BRAIN_LEDGER_IN
iptables -C INPUT -s 172.30.77.2/32 -j BRAIN_LEDGER_OUT
iptables -C OUTPUT -d 172.30.77.2/32 -j REJECT
iptables -C OUTPUT -o br-brain-ledger -s 172.30.77.1/32 -d 172.30.77.2/32 -p tcp --sport 5432 -m conntrack --ctstate ESTABLISHED -j ACCEPT
nft -s list table bridge brain_ledger_rehearsal > /var/lib/brain-ledger-rehearsal/bridge-approved.rules
# No service starts here. No Caddy network attachment or route mutation here.
