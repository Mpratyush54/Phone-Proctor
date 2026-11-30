#!/bin/sh
# Phone-Proctor Network Lock: register and start the systemd unit (network-lock-spec.md).
set -e
if [ -x /usr/bin/netlock-service ]; then
  /usr/bin/netlock-service --release || true
  /usr/bin/netlock-service --install || true
fi
exit 0
