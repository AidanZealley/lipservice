#!/bin/sh
# Runs lipservice as a systemd user service on Linux: started now, restarted
# if it crashes, and started again at login, or at boot with lingering on.
# With ~/.config/lipservice/infisical.env, it gets secrets from Infisical too.
# Run it again after moving the checkout, changing Node, or adding or
# removing that file.
set -eu

dir=$(cd "$(dirname "$0")/.." && pwd)
node=$(command -v node) || {
  echo "Node isn't on your PATH." >&2
  exit 1
}
if [ ! -f "$dir/.env" ]; then
  echo "Create $dir/.env first, from .env.example." >&2
  exit 1
fi

config="${XDG_CONFIG_HOME:-$HOME/.config}"
infisical="$config/lipservice/infisical.env"
start="$node --env-file=$dir/.env $dir/src/main.ts"
if [ -f "$infisical" ]; then
  command -v infisical >/dev/null || {
    echo "$infisical exists, but the infisical CLI isn't on your PATH." >&2
    exit 1
  }
  if [ -n "$(find "$infisical" -perm /077)" ]; then
    echo "$infisical holds a secret: chmod 600 it." >&2
    exit 1
  fi
  secrets="
EnvironmentFile=$infisical"
  start="/bin/sh $dir/scripts/with-infisical.sh $start"
fi

unit="$config/systemd/user/lipservice.service"
mkdir -p "$(dirname "$unit")"
cat >"$unit" <<UNIT
[Unit]
Description=lipservice, speech to text and text to speech
After=network-online.target
# Keep retrying, however long Infisical takes to come up.
StartLimitIntervalSec=0

[Service]
WorkingDirectory=$dir${secrets:-}
ExecStart=$start
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
UNIT

systemctl --user daemon-reload
systemctl --user enable lipservice.service
systemctl --user restart lipservice.service
echo "lipservice is running as the user service lipservice.service."
if [ -f "$infisical" ]; then
  echo "Its secrets come from Infisical, and the rest of its settings from $dir/.env."
fi

if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != yes ]; then
  echo "It starts when you log in. To start it at boot instead, run: loginctl enable-linger $USER"
fi
