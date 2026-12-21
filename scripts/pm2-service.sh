#!/usr/bin/env bash
set -Eeuo pipefail
export PM2_HOME=/var/lib/cyxapuk-ai/pm2
export PATH=/opt/cyxapuk-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
case "${1:-}" in
  start) /opt/cyxapuk-node/bin/pm2 startOrReload /opt/cyxapuk-ai/ecosystem.config.cjs --update-env; /opt/cyxapuk-node/bin/pm2 save ;;
  stop) /opt/cyxapuk-node/bin/pm2 kill ;;
  reload) /opt/cyxapuk-node/bin/pm2 startOrReload /opt/cyxapuk-ai/ecosystem.config.cjs --update-env; /opt/cyxapuk-node/bin/pm2 save ;;
  *) exit 2 ;;
esac
