#!/bin/bash
set -e

# ----------- À PERSONNALISER -----------
DOMAIN="example.com"                          # Ton domaine
EMAIL="you@example.com"                       # Email pour Let's Encrypt
PROJECT_DIR="/opt/e2e-chat"
GIT_REPO="https://github.com/Heiji-Neko/Anon-chat.git"  # Repo public
# ---------------------------------------

echo "==> Mise à jour"
sudo apt update && sudo apt upgrade -y

echo "==> Install git, curl, Nginx, Certbot"
sudo apt install -y git curl nginx certbot python3-certbot-nginx

echo "==> Install Docker + Compose"
sudo apt install -y apt-transport-https ca-certificates software-properties-common lsb-release
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor \
  -o /usr/share/keyrings/docker-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/docker-archive-keyring.gpg] \
https://download.docker.com/linux/ubuntu $(lsb_release -cs) stable" \
| sudo tee /etc/apt/sources.list.d/docker.list
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo systemctl enable docker
sudo usermod -aG docker $USER || true

echo "==> Clone (ou update) du repo"
sudo mkdir -p "$PROJECT_DIR"; sudo chown $USER:$USER "$PROJECT_DIR"
cd "$PROJECT_DIR"
if [ -d .git ]; then
  git pull --rebase
else
  git clone "$GIT_REPO" .
fi

echo "==> Préparation pour ACME"
sudo mkdir -p /var/www/certbot
sudo chown www-data:www-data /var/www/certbot
sudo mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled

echo "==> Nginx phase 1 (HTTP)"
SITE="/etc/nginx/sites-available/${DOMAIN}.conf"
sudo tee "$SITE" >/dev/null <<EOF
server {
    listen 80;
    server_name ${DOMAIN};
    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }
    location / {
        return 301 https://\$host\$request_uri;
    }
}
EOF
sudo ln -sf "$SITE" "/etc/nginx/sites-enabled/${DOMAIN}.conf"
sudo nginx -t && sudo systemctl reload nginx

echo "==> Lancement docker-compose"
if command -v docker-compose >/dev/null 2>&1; then
  docker-compose up -d --build
else
  docker compose up -d --build
fi

echo "==> Certificat Let's Encrypt"
sudo certbot certonly --webroot -w /var/www/certbot -d "${DOMAIN}" --email "${EMAIL}" --agree-tos --no-eff-email

echo "==> Nginx phase 2 (HTTPS + proxy)"
sudo tee "$SITE" >/dev/null <<EOF
server {
    listen 80;
    server_name ${DOMAIN};
    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }
    location / {
        return 301 https://\$host\$request_uri;
    }
}
server {
    listen 443 ssl http2;
    server_name ${DOMAIN};
    ssl_certificate /etc/letsencrypt/live/${DOMAIN}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${DOMAIN}/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;
    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 86400;
    }
}
EOF
sudo nginx -t && sudo systemctl reload nginx

echo "✅ Terminé ! Va sur https://${DOMAIN}"
echo "ℹ️ Ton app écoute en 8000 (host) via docker-compose et Nginx gère TLS + WebSocket."
