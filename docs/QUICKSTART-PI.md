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

