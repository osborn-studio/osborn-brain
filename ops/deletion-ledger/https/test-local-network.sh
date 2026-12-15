#!/usr/bin/env bash
# Run on a Linux host as root. All mutations stay in a disposable network namespace.
set -euo pipefail
cd "$(dirname "$0")"
[[ $(uname -s) == Linux && $(id -u) == 0 ]]
unshare --net bash -seu -o pipefail <<'INNER'
[[ $(readlink /proc/self/ns/net) != "$(readlink /proc/1/ns/net)" ]]
iptables -N DOCKER-USER
# Exercise only the ledger's own boot rules and the exact startup comparator.
sed -n '/^  iptables -N BRAIN_LEDGER_OUT$/,/^  iptables -I OUTPUT 1 -o /p' ../personal/supervise.sh | bash -eu
check() {
  sed -n "/^python3 - <<'PYGUARD'$/,/^PYGUARD$/p" start.sh | bash -eu
}
[[ $(grep -c '^PYGUARD$' start.sh) == 1 ]]
check
iptables -R BRAIN_LEDGER_OUT 2 -d 192.0.2.1/32 -p tcp --dport 5432 -j ACCEPT
if check 2>/dev/null; then echo 'Unexpected egress accepted'; exit 1; fi
iptables -R BRAIN_LEDGER_OUT 2 -d 172.30.77.1/32 -p tcp --dport 5432 -j ACCEPT
check
iptables -D OUTPUT -d 172.30.77.2/32 -j REJECT
iptables -I OUTPUT 1 -d 172.30.77.2/32 -j REJECT
if check 2>/dev/null; then echo 'Shadowed database replies accepted'; exit 1; fi
echo 'PASS local database rules and drift rejection'
INNER
