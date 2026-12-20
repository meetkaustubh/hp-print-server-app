#!/usr/bin/env bash
# Print Nimbus updater. Pulls the newest code from GitHub, installs it, restarts, and rolls back if it does not start.
# Runs by itself every 15 minutes (systemd timer) and on demand:  sudo pn-update [--now] [--force]
#   --now    run even when AUTO_UPDATE=0 (used by the Check for updates button)
#   --force  reinstall even if the version is unchanged, and retry a commit that was rolled back
# Settings live in /etc/printnimbus-update.conf  (REPO, BRANCH, AUTO_UPDATE=1|0)
set -uo pipefail
CONF=${PN_CONF:-/etc/printnimbus-update.conf}
REPO="https://github.com/meetkaustubh/hp-print-server-app.git"; BRANCH=main; AUTO_UPDATE=1
[ -f "$CONF" ] && . "$CONF"
FORCE=0; NOW=0
for a in "$@"; do case "$a" in --force) FORCE=1; NOW=1 ;; --now) NOW=1 ;; esac; done
MANUAL=$NOW; [ -t 1 ] && MANUAL=1
[ "$(id -u)" -eq 0 ] || [ -n "${PN_TEST:-}" ] || { echo "Run as root: sudo pn-update" >&2; exit 1; }
if [ "$AUTO_UPDATE" != "1" ] && [ "$MANUAL" -eq 0 ]; then exit 0; fi

APP=${PN_APP:-/opt/printnimbus}; PREV=$APP.prev; SRC=${PN_SRC:-/var/lib/printnimbus-src}
LOG=${PN_LOG:-/var/log/printnimbus-update.log}
HEALTH=${PN_HEALTH:-http://127.0.0.1/api/config}
log() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }
STATUS=${PN_STATUS:-/var/lib/printnimbus/update-status.json}
# status() deployed latest result message : read by the admin pages (fixed words only, so the JSON is always valid)
status() { printf '{"checked_at":%s000,"deployed":"%s","latest":"%s","result":"%s","message":"%s"}\n' "$(date +%s)" "$1" "$2" "$3" "$4" > "$STATUS.tmp" 2>/dev/null && chmod 644 "$STATUS.tmp" && mv "$STATUS.tmp" "$STATUS"; }
exec 9>"${PN_LOCK:-/run/printnimbus-update.lock}"; flock -n 9 || { log "another update is running"; exit 0; }

if [ ! -d "$SRC/.git" ]; then rm -rf "$SRC"; git clone -q --depth=1 --branch "$BRANCH" "$REPO" "$SRC" || { log "clone failed (no internet?)"; exit 0; }; fi
cd "$SRC" || exit 1
git remote set-url origin "$REPO"
OLD=$(cat "$APP/.deployed-commit" 2>/dev/null || echo none)
git fetch -q --depth=1 origin "$BRANCH" || { log "fetch failed (no internet?)"; status "$OLD" "" "offline" "Could not reach GitHub"; exit 0; }
NEW=$(git rev-parse FETCH_HEAD)
if [ "$NEW" = "$OLD" ] && [ "$FORCE" -eq 0 ]; then status "$OLD" "$NEW" "ok" "Up to date"; echo "Already up to date (${NEW:0:7})."; exit 0; fi
if [ "$FORCE" -eq 0 ] && [ -f "$APP/.skip-commit" ] && [ "$(cat "$APP/.skip-commit")" = "$NEW" ]; then status "$OLD" "$NEW" "rolled_back" "This version did not work and was skipped"; echo "Skipping ${NEW:0:7}: it failed earlier. Push a newer version, or use force."; exit 0; fi
git checkout -q -f FETCH_HEAD

# the new code must pass a quick syntax check before it replaces the running copy
for f in src/server.js src/app.js src/jobs.js; do node --check "$f" 2>/dev/null || { log "new code failed syntax check ($f); update skipped"; status "$OLD" "$NEW" "rolled_back" "New version failed a syntax check and was not installed"; exit 1; }; done

log "updating ${OLD:0:7} -> ${NEW:0:7}"
rm -rf "$PREV"; cp -a "$APP" "$PREV"
# replace the code but keep node_modules; any failure restores the previous copy
find "$APP" -mindepth 1 -maxdepth 1 ! -name node_modules ! -name data -exec rm -rf {} +
if ! ( cd "$SRC" && tar --exclude=.git --exclude=node_modules --exclude=data -cf - . ) | ( cd "$APP" && tar -xf - ); then
  log "copy failed; restoring previous version"; rm -rf "$APP"; cp -a "$PREV" "$APP"; status "$OLD" "$NEW" "failed" "Copying the new version failed"; exit 1
fi
# rsync keeps node_modules in place; reinstall only when the dependency list changed
if ! cmp -s "$SRC/package-lock.json" "$PREV/package-lock.json" || [ ! -d "$APP/node_modules" ]; then
  ( cd "$APP" && npm ci --omit=dev --no-audit --no-fund >>"$LOG" 2>&1 ) || log "npm install failed"
fi
chmod -R u=rwX,go=rX "$APP"; chmod +x "$APP"/deploy/*.sh; [ -z "${PN_TEST:-}" ] && chown -R root:root "$APP"
echo "$NEW" > "$APP/.deployed-commit"
if [ -z "${PN_TEST:-}" ]; then
  cp "$APP/deploy/printnimbus.service" /etc/systemd/system/printnimbus.service
  cp "$APP/deploy/printnimbus-update.service" "$APP/deploy/printnimbus-update.timer" "$APP/deploy/printnimbus-ops.service" "$APP/deploy/printnimbus-ops.path" /etc/systemd/system/ 2>/dev/null
  # units added in newer versions are switched on here, so units installed earlier pick them up automatically
  install -d -o printnimbus -g printnimbus -m 770 /var/lib/printnimbus/ops 2>/dev/null
  touch /var/log/printnimbus-update.log; chmod 644 /var/log/printnimbus-update.log
  systemctl daemon-reload; systemctl enable --now printnimbus-ops.path >/dev/null 2>&1; systemctl restart printnimbus
else eval "$PN_TEST_RESTART"; fi

ok=0; for i in $(seq 1 20); do sleep 2; curl -fsS -m 3 "$HEALTH" >/dev/null 2>&1 && { ok=1; break; }; done
if [ "$ok" -eq 1 ]; then log "updated OK to ${NEW:0:7}"; status "$NEW" "$NEW" "ok" "Updated"; echo "Updated to ${NEW:0:7}."; exit 0; fi

log "new version did not start; rolling back to ${OLD:0:7}"
rm -rf "$APP"; cp -a "$PREV" "$APP"; echo "$OLD" > "$APP/.deployed-commit"
if [ -z "${PN_TEST:-}" ]; then cp "$APP/deploy/printnimbus.service" /etc/systemd/system/printnimbus.service; systemctl daemon-reload; systemctl restart printnimbus
else eval "$PN_TEST_RESTART"; fi
# remember the bad commit so we do not retry it every 15 minutes
echo "$NEW" > "$APP/.skip-commit"
status "$OLD" "$NEW" "rolled_back" "The new version did not start; the previous version was restored"
log "rolled back. The bad commit ${NEW:0:7} will be skipped until a newer one is pushed."
exit 1
