#!/bin/sh
# Build Glutton's config from environment variables, then start it.
# Upstream's config.yaml is kept as the base so new upstream defaults are picked up.
set -eu

CONF=/tmp/glutton-config
rm -rf "$CONF" && mkdir -p "$CONF" && cp -r /opt/glutton/config/. "$CONF/"
FILE="$CONF/config.yaml"

IFACE="${GLUTTON_INTERFACE:-eth0}"
# The real sshd of the host. Glutton never redirects this port: get it wrong and you lock yourself out.
SSH_PORT="${HOST_SSH_PORT:-22}"

sed -i "s|^interface:.*|interface: ${IFACE}|" "$FILE"
# Public addresses of the sensor, scrubbed from what is sent to the collector.
sed -i "s|^addresses:.*|addresses: [${GLUTTON_ADDRESSES:-}]|" "$FILE"
# Ports of real services on this host (dashboard...) that must not be swallowed by the honeypot.
sed -i "s|^    incoming: \[\].*|    incoming: [${GLUTTON_IGNORE_PORTS:-}]|" "$FILE"

if [ -n "${COLLECTOR_URL:-}" ]; then
    sed -i '/^producers:/,/^  hpfeeds:/ s/enabled: false/enabled: true/' "$FILE"
    sed -i "s|^    remote:.*|    remote: ${COLLECTOR_URL}|" "$FILE"
fi

echo "glutton: interface=${IFACE} host-ssh-port=${SSH_PORT} ignored-ports=[${GLUTTON_IGNORE_PORTS:-}]"
exec bin/server -i "$IFACE" -s "$SSH_PORT" -c "$CONF/" --var-dir /var/lib/glutton "$@"
