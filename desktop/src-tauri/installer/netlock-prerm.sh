#!/bin/sh
# Phone-Proctor Network Lock: stop and remove the unit and every lock rule.
if [ -x /usr/bin/netlock-service ]; then
  /usr/bin/netlock-service --uninstall || true
fi
exit 0
