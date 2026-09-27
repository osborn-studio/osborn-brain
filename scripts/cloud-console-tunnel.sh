#!/bin/sh
# Open the cloud Brain console on this Mac: http://localhost:43127/
# Forwards [::1]:43127 (IPv6 loopback) so it never collides with the local Brain on 127.0.0.1:43127.
# Needs a private ~/.ssh/config entry `daoplatform-console` (see docs/deployment/CLOUD-CONSOLE.md).
# Ctrl-C closes the tunnel.
set -eu
exec ssh -N \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -L '[::1]:43127:127.0.0.1:43127' \
  daoplatform-console
