#!/usr/bin/env bash
# Connects this unit to your own web address through a Cloudflare Tunnel (no router changes, HTTPS included).
#   sudo bash deploy/setup-tunnel.sh
# You paste the tunnel token from the Cloudflare dashboard (Zero Trust > Networks > Tunnels). It is typed hidden and is never
# written to a log or to this folder; cloudflared keeps it in its own systemd service.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root: sudo bash $0" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

TOKEN="${1:-}"
if [ -z "$TOKEN" ]; then
  echo "Paste your Cloudflare tunnel token and press Enter (nothing will show as you paste)."
  read -rs TOKEN; echo
fi
TOKEN=$(printf '%s' "$TOKEN" | tr -d '[:space:]')
# the dashboard also shows a whole command: "sudo cloudflared service install <token>". Accept that too.
TOKEN=${TOKEN##*install}
[[ "$TOKEN" =~ ^[A-Za-z0-9_=+/-]{40,}$ ]] || { echo "That does not look like a tunnel token (a long string of letters and numbers). Copy it again from Cloudflare." >&2; exit 1; }

if ! command -v cloudflared >/dev/null; then
  echo "==> Installing cloudflared"
  apt-get install -y --no-install-recommends curl ca-certificates gnupg >/dev/null
  mkdir -p --mode=0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -y
  apt-get install -y cloudflared
fi

echo "==> Connecting the tunnel"
cloudflared service uninstall >/dev/null 2>&1 || true
cloudflared service install "$TOKEN"
systemctl enable --now cloudflared >/dev/null 2>&1 || true
sleep 5
if systemctl is-active --quiet cloudflared; then
  echo
  echo "Tunnel is running. Next, in Cloudflare add a public hostname for this tunnel:"
  echo "   Hostname: your address, e.g. print.yourdomain.in     Service: HTTP   URL: localhost:80"
  echo "Then in this kiosk's admin Settings, set the public web address to https://<that hostname>."
else
  echo "The tunnel service did not start. Look at:  sudo journalctl -u cloudflared -n 40 --no-pager" >&2
  exit 1
fi
