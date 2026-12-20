#!/usr/bin/env bash
# Runs as root. Started by printnimbus-ops.path whenever the app drops a request file in the ops folder.
# It understands a fixed list of action names and nothing else; the app can never pass a command or arguments.
#   request file:  req-<16 hex>.<action>     answer file:  res-<16 hex>.txt  (first line "ok" or "fail", then output)
set -uo pipefail
OPS=${PN_OPS_DIR:-/var/lib/printnimbus/ops}
APP=${PN_APP:-/opt/printnimbus}
OWNER=${PN_OWNER:-printnimbus}
shopt -s nullglob

reply() {  # id, status, output
  local f="$OPS/res-$1.txt"
  { echo "$2"; printf '%s\n' "$3" | tail -n 40 | head -c 3500; } > "$f.tmp"
  [ -n "${PN_TEST:-}" ] || chown "$OWNER":"$OWNER" "$f.tmp"
  mv "$f.tmp" "$f"
}
sysctl_do() { [ -n "${PN_TEST:-}" ] && { echo "TEST: $*" >> "$OPS/test-calls.log"; return 0; }; "$@"; }

for req in "$OPS"/req-*; do
  name=${req##*/}
  [[ "$name" =~ ^req-([0-9a-f]{16})\.([a-z-]{3,20})$ ]] || { rm -f -- "$req"; continue; }
  id=${BASH_REMATCH[1]}; action=${BASH_REMATCH[2]}
  rm -f -- "$req"
  case "$action" in
    restart-app)
      reply "$id" ok "The app is restarting. This page will reconnect in a few seconds."
      sleep 1; sysctl_do systemctl restart printnimbus ;;
    restart-cups)
      if out=$(sysctl_do systemctl restart cups 2>&1); then reply "$id" ok "The printing service was restarted."; else reply "$id" fail "$out"; fi ;;
    resume-printer)
      out=""; ok=1
      while read -r p; do [ -z "$p" ] && continue; out+=$(sysctl_do cupsenable "$p" 2>&1; sysctl_do cupsaccept "$p" 2>&1); done < <( [ -n "${PN_TEST:-}" ] && echo TestPrinter || lpstat -e 2>/dev/null )
      reply "$id" ok "Printers were switched back on.${out:+ $out}" ;;
    clear-queue)
      if out=$(sysctl_do cancel -a 2>&1); then reply "$id" ok "Stuck print jobs were cleared."; else reply "$id" fail "$out"; fi ;;
    update-now|force-update)
      flag=--now; [ "$action" = force-update ] && flag="--now --force"
      if [ -n "${PN_TEST:-}" ]; then echo "TEST: update.sh $flag" >> "$OPS/test-calls.log"; reply "$id" ok "test update"; else
        if out=$("$APP/deploy/update.sh" $flag 2>&1); then reply "$id" ok "${out:-Update check finished.}"; else reply "$id" fail "${out:-The update did not finish. See the update log.}"; fi
      fi ;;
    rollback)
      if [ -n "${PN_TEST:-}" ]; then echo "TEST: rollback" >> "$OPS/test-calls.log"; reply "$id" ok "test rollback"; else
        if [ -d "$APP.prev" ]; then
          rm -rf "$APP.bad"; mv "$APP" "$APP.bad" && cp -a "$APP.prev" "$APP" && systemctl restart printnimbus \
            && reply "$id" ok "Went back to the previous version." || reply "$id" fail "Could not switch versions."
          # keep the bad commit marked so the updater does not install it again
          [ -f "$APP.bad/.deployed-commit" ] && cp "$APP.bad/.deployed-commit" "$APP/.skip-commit"
          prev=$(cat "$APP/.deployed-commit" 2>/dev/null); bad=$(cat "$APP/.skip-commit" 2>/dev/null)
          printf '{"checked_at":%s000,"deployed":"%s","latest":"%s","result":"rolled_back","message":"Went back to the previous version"}\n' "$(date +%s)" "$prev" "$bad" > "${PN_UPDATE_STATUS:-/var/lib/printnimbus/update-status.json}" 2>/dev/null
        else reply "$id" fail "There is no previous version saved."; fi
      fi ;;
    reboot)
      reply "$id" ok "The device is restarting. Give it about a minute, then reload this page."
      sleep 2; sysctl_do systemctl reboot ;;
    *) reply "$id" fail "Unknown action" ;;
  esac
done
exit 0
