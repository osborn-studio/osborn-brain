#!/bin/sh
# Open the cloud Brain console on this Mac: http://brain-cloud.localhost:43127/
# Forwards [::1]:43127 (IPv6 loopback) so it never collides with the local Brain on 127.0.0.1:43127.
# The cloud console accepts only the brain-cloud.localhost hostname and the local console never does,
# so if the tunnel is down and a browser falls back to IPv4, the request is refused (403), not misrouted.
# Needs a private ~/.ssh/config entry `daoplatform-console` (see docs/deployment/CLOUD-CONSOLE.md).
# Ctrl-C closes the tunnel.
set -eu
exec ssh -N \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -L '[::1]:43127:127.0.0.1:43127' \
  daoplatform-console
