#!/usr/bin/env bash
# Sets one relay env value. Installed as /usr/local/sbin/despell-hsk-set-env (hsk/relay/README.md).
# The value comes on standard input, never as an argument (no shell history, no process list), and is never printed.
# Only names listed in relay.env.example (commented defaults included) are taken.
#
#   from an admin machine (value on the clipboard):  pbpaste | ssh <server> 'sudo despell-hsk-set-env HSK_RELAY_SHARED_SECRET'
#   when it is decided to switch it on:              sudo systemctl restart despell-hsk-agent
set -euo pipefail

ENV_FILE=/etc/despell-hsk-agent/agent.env
EXAMPLE=/opt/despell-hsk-agent/app/hsk/relay/deploy/relay.env.example
[[ $EUID -eq 0 ]] || { echo "run as root: sudo despell-hsk-set-env <name>"; exit 1; }
KEY=${1:-}
[[ $KEY =~ ^HSK_[A-Z0-9_]{1,60}$ ]] || { echo "usage: despell-hsk-set-env <HSK_ name>  (the value on standard input)"; exit 2; }
[[ -f $ENV_FILE ]] || { echo "$ENV_FILE does not exist (hsk/relay/README.md, \"Deploying on a fixed-IP server\", step 3)"; exit 2; }
VALUE=$(head -c 4096 | tr -d '\r\n')
[[ -n $VALUE ]] || { echo "the value is empty (check the clipboard)"; exit 2; }
if ! grep -q "^$KEY=" "$ENV_FILE"; then
  grep -q -E "^(# )?$KEY=" "$EXAMPLE" || { echo "$KEY is in neither $ENV_FILE nor $EXAMPLE"; exit 2; }
  printf '%s=\n' "$KEY" >>"$ENV_FILE"
fi

TMP=$(mktemp /etc/despell-hsk-agent/agent.env.tmp.XXXXXX)
# However this ends, no file holding the value stays behind.
trap 'rm -f "$TMP"' EXIT
chmod 600 "$TMP"
# awk with the value in its environment (root only), so characters like / & \ go in as they are.
KEY="$KEY" VALUE="$VALUE" awk 'BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VALUE"] } index($0, k "=") == 1 { print k "=" v; next } { print }' "$ENV_FILE" >"$TMP"
chown root:root "$TMP"
mv "$TMP" "$ENV_FILE"
echo "$KEY: set (${#VALUE} characters). The running relay keeps the old value; only when it is decided to switch this on: sudo systemctl restart despell-hsk-agent"
