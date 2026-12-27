#!/usr/bin/env bash
# ==============================================================================
# coturn TURN Server Setup for OCI VM.Standard.E2.1.Micro (1 OCPU, 1 GB RAM)
# Target Domain: stealth-chat.duckdns.org
# ==============================================================================
set -e

if [ "$EUID" -ne 0 ]; then
  SUDO="sudo"
else
  SUDO=""
fi

DOMAIN="${TURN_HOST:-stealth-chat.duckdns.org}"
PUBLIC_IP="${OCI_PUBLIC_IP:-$(curl -fsSL https://ifconfig.me || curl -fsSL https://api.ipify.org)}"
PRIVATE_IP="${OCI_PRIVATE_IP:-$(hostname -I | awk '{print $1}')}"
MIN_PORT="${TURN_MIN_PORT:-49152}"
MAX_PORT="${TURN_MAX_PORT:-49252}"
SERVER_DIR="${CHAT_SERVER_DIR:-$HOME/chat-server}"

if [ -z "$PUBLIC_IP" ] || [ -z "$PRIVATE_IP" ]; then
  echo "ERROR: Could not detect OCI_PUBLIC_IP or OCI_PRIVATE_IP. Pass them as env vars."
  exit 1
fi

echo "Installing coturn for ${DOMAIN} (public=${PUBLIC_IP}, private=${PRIVATE_IP})..."
$SUDO apt-get update -y
$SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y coturn openssl

# Reuse existing TURN_SECRET from .env if present; otherwise generate a strong 32-byte hex secret
ENV_FILE="${SERVER_DIR}/.env"
TURN_SECRET=""
if [ -f "$ENV_FILE" ]; then
  TURN_SECRET="$(grep -E '^TURN_SECRET=' "$ENV_FILE" | head -n1 | cut -d'=' -f2- | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true)"
fi
if [ -z "$TURN_SECRET" ]; then
  TURN_SECRET="$(openssl rand -hex 32)"
  mkdir -p "$SERVER_DIR"
  touch "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  {
    echo ""
    echo "TURN_SECRET=${TURN_SECRET}"
    echo "TURN_HOST=${DOMAIN}"
    echo "TURN_UDP_PORT=3478"
    echo "TURN_TLS_PORT=5349"
    echo "TURN_TTL_SECONDS=3600"
  } >> "$ENV_FILE"
  echo "Generated TURN_SECRET and saved to ${ENV_FILE}"
fi

# Enable coturn daemon
$SUDO sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn

# Optional Let's Encrypt certs for TURNS (TLS TCP 5349)
CERT_PATH="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"
KEY_PATH="/etc/letsencrypt/live/${DOMAIN}/privkey.pem"
TLS_BLOCK=""
if [ -f "$CERT_PATH" ] && [ -f "$KEY_PATH" ]; then
  # Ensure turnserver user can read certs via group/copy hook
  $SUDO mkdir -p /etc/coturn/certs
  $SUDO cp "$CERT_PATH" /etc/coturn/certs/fullchain.pem
  $SUDO cp "$KEY_PATH" /etc/coturn/certs/privkey.pem
  $SUDO chown -R turnserver:turnserver /etc/coturn/certs
  $SUDO chmod 600 /etc/coturn/certs/privkey.pem
  TLS_BLOCK="cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem"
  # Install certbot deploy hook so renewed certs update coturn automatically
  $SUDO mkdir -p /etc/letsencrypt/renewal-hooks/deploy
  $SUDO tee /etc/letsencrypt/renewal-hooks/deploy/reload-coturn.sh > /dev/null <<EOF
#!/usr/bin/env bash
cp "$CERT_PATH" /etc/coturn/certs/fullchain.pem
cp "$KEY_PATH" /etc/coturn/certs/privkey.pem
chown -R turnserver:turnserver /etc/coturn/certs
chmod 600 /etc/coturn/certs/privkey.pem
systemctl reload coturn || systemctl restart coturn
EOF
  $SUDO chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-coturn.sh
else
  echo "WARN: Let's Encrypt cert not found at ${CERT_PATH}; TURNS on 5349 will remain disabled until certs exist."
  TLS_BLOCK="no-tls"
fi

# Write lean low-memory /etc/turnserver.conf tuned for OCI VM.Standard.E2.1.Micro
$SUDO tee /etc/turnserver.conf > /dev/null <<EOF
listening-port=3478
tls-listening-port=5349
listening-ip=0.0.0.0
relay-ip=${PRIVATE_IP}
external-ip=${PUBLIC_IP}/${PRIVATE_IP}
min-port=${MIN_PORT}
max-port=${MAX_PORT}

realm=${DOMAIN}
fingerprint
use-auth-secret
static-auth-secret=${TURN_SECRET}
stale-nonce=600

no-multicast-peers
no-cli
no-tcp-relay
no-dtls
max-bps=2000000
total-quota=100
user-quota=10

# Minimal logging to conserve RAM/disk on 1 GB VM
no-stdout-log
syslog
simple-log

${TLS_BLOCK}
EOF

# Open host firewall ports idempotently (iptables + ufw)
echo "Opening host firewall ports for TURN (${MIN_PORT}-${MAX_PORT}/udp, 3478/tcp+udp, 5349/tcp)..."
$SUDO iptables -C INPUT -p udp --dport 3478 -j ACCEPT 2>/dev/null || $SUDO iptables -I INPUT 1 -p udp --dport 3478 -j ACCEPT 2>/dev/null || true
$SUDO iptables -C INPUT -p tcp --dport 3478 -j ACCEPT 2>/dev/null || $SUDO iptables -I INPUT 1 -p tcp --dport 3478 -j ACCEPT 2>/dev/null || true
$SUDO iptables -C INPUT -p tcp --dport 5349 -j ACCEPT 2>/dev/null || $SUDO iptables -I INPUT 1 -p tcp --dport 5349 -j ACCEPT 2>/dev/null || true
$SUDO iptables -C INPUT -p udp --dport "${MIN_PORT}:${MAX_PORT}" -j ACCEPT 2>/dev/null || $SUDO iptables -I INPUT 1 -p udp --dport "${MIN_PORT}:${MAX_PORT}" -j ACCEPT 2>/dev/null || true
$SUDO netfilter-persistent save 2>/dev/null || true

if command -v ufw > /dev/null; then
  $SUDO ufw allow 3478/udp 2>/dev/null || true
  $SUDO ufw allow 3478/tcp 2>/dev/null || true
  $SUDO ufw allow 5349/tcp 2>/dev/null || true
  $SUDO ufw allow "${MIN_PORT}:${MAX_PORT}/udp" 2>/dev/null || true
fi

$SUDO systemctl enable coturn
$SUDO systemctl restart coturn

echo ""
echo "=================================================================="
echo " coturn configured and restarted!"
echo " Restart PM2 server so it picks up ${ENV_FILE}:"
echo "   cd ${SERVER_DIR} && pm2 restart stealth-chat-server --update-env"
echo ""
echo " REQUIRED MANUAL STEP in Oracle Cloud Console VCN Security List:"
echo "   - Ingress UDP 3478   (STUN/TURN)"
echo "   - Ingress TCP 3478   (TURN TCP fallback)"
echo "   - Ingress TCP 5349   (TURNS TLS fallback)"
echo "   - Ingress UDP ${MIN_PORT}-${MAX_PORT} (SRTP media relay)"
echo "=================================================================="
