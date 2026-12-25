#!/usr/bin/env bash
# Installs / updates Marginalia on an Ubuntu server (Oracle Cloud Always Free, Ubuntu 24.04).
# Run by deploy.ps1 from the PC; safe to run again.
#   bash setup.sh <domain>
# Expects the code in ~/marginalia (and the library in ~/marginalia/data); a new settings file
# uploaded as ~/marginalia/.env.upload replaces .env.
set -euo pipefail
DOMAIN="${1:?usage: setup.sh <domain>}"
APP="$HOME/marginalia"
cd "$APP"

echo "== system packages"
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-venv python3-dev build-essential caddy iptables-persistent >/dev/null

echo "== swap (only on small machines)"
if [ "$(free -m | awk '/Mem:/{print $2}')" -lt 4000 ] && ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile >/dev/null && sudo swapon /swapfile
  grep -q /swapfile /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

echo "== firewall: open web ports (Oracle's Ubuntu image blocks them by default)"
for p in 80 443; do
  sudo iptables -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 1 -p tcp --dport $p -j ACCEPT
done
sudo netfilter-persistent save >/dev/null

echo "== python packages (first time takes a few minutes)"
[ -d backend/.venv ] || python3 -m venv backend/.venv
backend/.venv/bin/pip install -q --upgrade pip
backend/.venv/bin/pip install -q -r backend/requirements.txt

echo "== settings (.env)"
[ -f .env.upload ] && mv .env.upload .env
touch .env
chmod 600 .env
if ! grep -q '^MARGINALIA_PASSWORD=.' .env; then
  echo "!! No password set. Run deploy.ps1 with -Password, otherwise anyone could open your library." >&2
  exit 1
fi
sed -i '/^OLLAMA_/d' .env  # no local AI model on the server; Gemini (free key) answers instead

echo "== background service"
sudo tee /etc/systemd/system/marginalia.service >/dev/null <<EOF
[Unit]
Description=Marginalia reading companion
After=network-online.target

[Service]
User=$USER
WorkingDirectory=$APP/backend
ExecStart=$APP/backend/.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --proxy-headers --forwarded-allow-ips 127.0.0.1
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

echo "== HTTPS (Caddy gets a free certificate for $DOMAIN)"
sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
$DOMAIN {
    encode gzip
    reverse_proxy 127.0.0.1:8000
}
EOF

sudo systemctl daemon-reload
sudo systemctl enable -q marginalia caddy
sudo systemctl restart marginalia caddy

sleep 4
if curl -fsS -o /dev/null http://127.0.0.1:8000/login; then
  echo "== done: https://$DOMAIN"
else
  echo "!! Marginalia did not start. Last log lines:" >&2
  sudo journalctl -u marginalia -n 30 --no-pager >&2
  exit 1
fi
