#!/usr/bin/env bash
# Lets you reach this unit from anywhere to change code, check logs and restart it, without opening any port on your router.
# Uses Tailscale (free for personal use) plus SSH.   sudo ./deploy/remote-access.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root: sudo $0" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
apt-get install -y --no-install-recommends openssh-server curl ca-certificates >/dev/null
systemctl enable --now ssh
if ! command -v tailscale >/dev/null; then curl -fsSL https://tailscale.com/install.sh | sh; fi
systemctl enable --now tailscaled
echo
echo "A sign-in link will appear below. Open it on any device, sign in to Tailscale, and approve this unit."
tailscale up --ssh --hostname "$(hostname)"
echo
echo "Done. This unit is now reachable as:  $(tailscale ip -4 | head -1)   (name: $(hostname))"
echo "From your laptop/phone with Tailscale installed:  ssh <your-pi-user>@$(hostname)"
