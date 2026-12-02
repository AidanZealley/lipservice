#!/bin/sh
# Runs lipservice as a systemd user service on Linux: started now, restarted
# if it crashes, and started again at login, or at boot with lingering on.
# Run it again after moving the checkout or changing Node.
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

unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/lipservice.service"
mkdir -p "$(dirname "$unit")"
cat >"$unit" <<EOF
[Unit]
Description=lipservice, speech to text and text to speech
After=network-online.target

[Service]
WorkingDirectory=$dir
ExecStart=$node --env-file=$dir/.env $dir/src/main.ts
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable lipservice.service
systemctl --user restart lipservice.service
echo "lipservice is running as the user service lipservice.service."

if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != yes ]; then
  echo "It starts when you log in. To start it at boot instead, run: loginctl enable-linger $USER"
fi
