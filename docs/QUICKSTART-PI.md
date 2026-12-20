# Raspberry Pi edition: quick start

## 1. Hardware

| Item | Notes |
|---|---|
| Raspberry Pi Zero 2 W + 16 GB+ A1/A2 SD card | Use a good card; the app writes very little. Pi 3/4/5 also work and are faster. |
| Printer | Any CUPS-supported printer. USB (via OTG adapter) or same-Wi-Fi network printer. |
| 5 V / 2.5 A PSU | Weak PSUs cause random Zero 2 W resets. |

## 2. Install (about 10 minutes)

1. Flash **Raspberry Pi OS Lite (64-bit)** with Raspberry Pi Imager. In its settings, set the hostname (e.g. `printnimbus`), a user and password, your Wi-Fi, and enable SSH.
2. Copy this folder to the Pi: `scp -r printnimbus pi@printnimbus.local:~`
3. SSH in and run:
   ```bash
   cd ~/printnimbus
   sudo ./deploy/install.sh --remote       # --remote also sets up remote access (step 5)
   sudo ./deploy/add-printer.sh             # pick your printer (or pass an ipp:// URI)
   ```
4. Open `http://printnimbus.local/admin`. Enter the **setup code** (shown by the installer, also saved as `PRINTNIMBUS-SETUP-CODE.txt` on the SD card's boot partition), choose an admin password. You then sign in with your unit's **module number** (`PN-XXXXXX`, unique per unit, shown by the installer and in `PRINTNIMBUS-SETUP-CODE.txt`) plus that password, then **Dashboard → Printer → Use this printer → Print test page**.

Forgot the admin password? SSH in: `sudo -u printnimbus env DATA_DIR=/var/lib/printnimbus node /opt/printnimbus/src/cli.js reset-admin`, then `sudo systemctl restart printnimbus`.

Logs: `journalctl -u printnimbus -f`.

## 5. Change code remotely (updates and access from anywhere)

**Automatic updates from GitHub.** The Pi checks the GitHub repo every 15 minutes. When there is a new commit on `main` it checks the code, installs it, restarts, and tests that the app answers. If it does not start, it puts the previous version back and skips that commit until you push a newer one. Settings and jobs in `/var/lib/printnimbus` are never touched.

So your workflow is: change the code anywhere (your laptop, GitHub's web editor, or ask Claude), push to `main`, and the Pi picks it up within 15 minutes.

* Update right now: `sudo pn-update` (add `--force` to reinstall the same version)
* See what happened: `cat /var/log/printnimbus-update.log`
* Pause updates on one unit: set `AUTO_UPDATE=0` in `/etc/printnimbus-update.conf`
* Follow another branch or repo (for testing): edit `BRANCH=` / `REPO=` in the same file, then `sudo pn-update`

**Reach the Pi from anywhere (no router changes).** `install.sh --remote` (or `sudo ./deploy/remote-access.sh` later) installs SSH and Tailscale. It prints a sign-in link; open it on any device and approve the Pi. Then, from any computer or phone with the Tailscale app signed in to the same account:

```bash
ssh <pi-user>@printnimbus          # shell on the Pi
sudo pn-update                     # pull the latest code now
sudo systemctl restart printnimbus
journalctl -u printnimbus -f       # live logs
```

For editing files directly on the Pi, use VS Code with the *Remote - SSH* extension and connect to `<pi-user>@printnimbus`. Code is in `/opt/printnimbus`, which the updater overwrites, so for a real change edit the repo and push. Treat edits made directly on the Pi as temporary tests.

Security: only devices signed in to your Tailscale account can reach SSH; no port is opened on your router. Keep your GitHub and Tailscale accounts protected with two-step sign-in, because whoever can push to `main` can change the code that runs on every unit.


## 6. Run it from your phone: two sign-ins

Open `https://<your public address>/admin` on any phone. The same page serves two people.

| | Shopkeeper | Developer (you) |
|---|---|---|
| Sign in with | module number + **admin password** | module number + **developer password** |
| Sees | Dashboard, Jobs, **Health & fixes**, Settings, Test lab, QR poster | everything the shopkeeper sees, plus **Developer** |
| Health & fixes | Checklist in plain words (printer, internet, stuck jobs, storage, power, updates) with a fix button next to each problem. Quick fixes: restart the app, restart the printing service, switch the printer back on, clear stuck jobs, restart the device, check for updates. | the same |
| Developer page | not shown, and refused by the server | live logs (app, job events, updates, system, printing service) with search and level filter, a **support bundle** download, version info, **Reinstall latest**, **Go back one version**, change developer password |

The developer password is created by `install.sh` and shown once at the end of the install. Write it down. For a unit installed earlier, create it once over SSH:

```bash
sudo -u printnimbus env DATA_DIR=/var/lib/printnimbus node /opt/printnimbus/src/cli.js dev-password
```

It is stored only as a hash. The shopkeeper's password never opens the Developer page, and secrets (keys, passwords, tokens) are hidden in every log and in the support bundle.

**How the fix buttons work without giving the app root access.** The app only drops a small request file in `/var/lib/printnimbus/ops`. A root service (`printnimbus-ops`) wakes up and runs `deploy/ops-runner.sh`, which knows eight action names and nothing else. Unknown names are ignored.

**Fixing a problem from your phone with Claude:**
1. A shopkeeper reports an issue (or you see it in the logs). On the Developer page press **Support bundle** and paste it into a chat with Claude.
2. Claude makes the change and opens a pull request on GitHub. Review and merge it into `main` from the GitHub app.
3. The unit installs it within 15 minutes, or press **Reinstall latest** on the Developer page to install it immediately.
4. If the new version does not start, the unit goes back to the old one by itself and the Health page says so. A version that failed is skipped until you push a newer one.

## 7. Put it on your own web address (Cloudflare Tunnel)

Customers reach the kiosk through your domain; nothing is opened on the shop's router and HTTPS is automatic.

1. Add your domain to a free Cloudflare account (Cloudflare walks you through pointing the domain's nameservers at it).
2. In Cloudflare: **Zero Trust → Networks → Tunnels → Create a tunnel** (type *Cloudflared*). Copy the **token** it shows.
3. On the Pi: `sudo bash /opt/printnimbus/deploy/setup-tunnel.sh` and paste the token when asked. It is typed hidden and stored only in the `cloudflared` service.
4. Back in Cloudflare, on the tunnel's **Public hostname** tab add a hostname such as `print.yourdomain.in` with service **HTTP** and URL **localhost:80**.
5. In the kiosk's admin **Settings**, set the public web address to `https://print.yourdomain.in`, then print the QR poster.
6. In the Razorpay dashboard set the webhook URL to `https://print.yourdomain.in/api/razorpay/webhook` with the same secret as in Settings.
