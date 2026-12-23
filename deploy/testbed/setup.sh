#!/bin/bash
# Invigil test stack on one Lightsail host: Postgres + Redis + LiveKit egress (docker), LiveKit server,
# control plane + console (systemd), nginx + Let's Encrypt. Synthetic data only.
# usage: sudo bash testbed-setup.sh <public-host> <branch>
set -euo pipefail
H=${1:?host}; BRANCH=${2:-phase0/hardening}; LK="lk.$H"
ROOT=/opt/invigil; SRC=$ROOT/src; mkdir -p $ROOT/{livekit,egress-out,evidence,run}
cd $ROOT

# ---- secrets (generated once) ----
if [ ! -f $ROOT/secrets.env ]; then
  r(){ openssl rand -hex 32; }
  cat > $ROOT/secrets.env <<EOF
PGPASS=$(r)
LK_KEY=API$(openssl rand -hex 6)
LK_SECRET=$(r)
SESSION_SECRET=$(r)
TOKEN_PEPPER=$(r)
DESKTOP_GATEWAY_KEY=$(r)
DEV_LOGIN_SECRET=$(r)
WORKER_SERVICE_TOKEN=$(r)
EOF
  chmod 600 $ROOT/secrets.env
fi
. $ROOT/secrets.env

# ---- source ----
if [ ! -d $SRC/.git ]; then git clone -q https://github.com/Mpratyush54/Phone-Proctor.git $SRC; fi
git -C $SRC fetch -q origin "$BRANCH"; git -C $SRC checkout -q -B testbed "origin/$BRANCH"

# ---- docker: postgres, redis, egress ----
cat > $ROOT/egress.yaml <<EOF
log_level: info
api_key: $LK_KEY
api_secret: $LK_SECRET
ws_url: ws://127.0.0.1:7880
redis:
  address: 127.0.0.1:6379
health_port: 9090
EOF
cat > $ROOT/compose.yml <<EOF
name: invigil
services:
  postgres:
    image: postgres:16
    environment: { POSTGRES_USER: proctor, POSTGRES_PASSWORD: "$PGPASS", POSTGRES_DB: proctor }
    ports: ["127.0.0.1:5432:5432"]
    volumes: [pgdata:/var/lib/postgresql/data]
    restart: unless-stopped
  redis:
    image: redis:7
    command: ["redis-server", "--save", "", "--appendonly", "no"]
    ports: ["127.0.0.1:6379:6379"]
    restart: unless-stopped
  egress:
    image: livekit/egress:v1.9.0
    network_mode: host
    environment: { EGRESS_CONFIG_FILE: /etc/egress.yaml }
    volumes: ["$ROOT/egress.yaml:/etc/egress.yaml:ro", "$ROOT/egress-out:/out"]
    restart: unless-stopped
volumes: { pgdata: {} }
EOF
chmod 777 $ROOT/egress-out
docker compose -f $ROOT/compose.yml up -d

# ---- LiveKit server ----
bash $SRC/tools/ci/fetch_livekit.sh $ROOT/livekit >/dev/null
cat > $ROOT/livekit.yaml <<EOF
port: 7880
bind_addresses: ["127.0.0.1"]
rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: true
redis:
  address: 127.0.0.1:6379
keys:
  $LK_KEY: $LK_SECRET
webhook:
  api_key: $LK_KEY
  urls: ["https://$H/api/v1/media/livekit-webhook"]
logging: { level: info }
EOF
cat > /etc/systemd/system/invigil-livekit.service <<EOF
[Unit]
After=network-online.target docker.service
[Service]
ExecStart=$ROOT/livekit/livekit-server --config $ROOT/livekit.yaml
Restart=always
[Install]
WantedBy=multi-user.target
EOF

# ---- control plane + console ----
cat > $SRC/server/.env <<EOF
NODE_ENV=development
API_HOST=127.0.0.1
API_PORT=8080
GATEWAY_HOST=127.0.0.1
GATEWAY_PORT=8081
WORKER_HOST=127.0.0.1
WORKER_PORT=8082
TRUST_PROXY=1
DATABASE_URL=postgres://proctor:$PGPASS@127.0.0.1:5432/proctor
SESSION_SECRET=$SESSION_SECRET
TOKEN_PEPPER=$TOKEN_PEPPER
DESKTOP_GATEWAY_KEY=$DESKTOP_GATEWAY_KEY
ORIGIN_ALLOWLIST=https://$H
PUBLIC_API_ORIGIN=https://$H
DEV_LOGIN_ENABLED=true
DEV_LOGIN_SECRET=$DEV_LOGIN_SECRET
EVIDENCE_DIR=$ROOT/evidence
LIVEKIT_URL=wss://$LK
LIVEKIT_API_URL=http://127.0.0.1:7880
LIVEKIT_API_KEY=$LK_KEY
LIVEKIT_API_SECRET=$LK_SECRET
WORKER_SERVICE_TOKEN=$WORKER_SERVICE_TOKEN
CLIPS_ENABLED=true
EGRESS_OUTPUT_DIR=$ROOT/egress-out
EGRESS_FILE_PREFIX=/out
EOF
chmod 600 $SRC/server/.env
(cd $SRC && npm --prefix server ci --no-fund --no-audit && npm --prefix admin ci --no-fund --no-audit && npm run build) > $ROOT/run/build.log 2>&1
cat > /etc/systemd/system/invigil-server.service <<EOF
[Unit]
After=network-online.target docker.service invigil-livekit.service
[Service]
WorkingDirectory=$SRC/server
ExecStart=/usr/bin/node --env-file=.env dist/runtime.js
Restart=always
StandardOutput=append:$ROOT/run/server.log
StandardError=append:$ROOT/run/server.log
[Install]
WantedBy=multi-user.target
EOF

# ---- nginx + TLS ----
cat > /etc/nginx/sites-available/invigil <<EOF
map \$http_upgrade \$connection_upgrade { default upgrade; '' close; }
server {
  listen 80; server_name $H $LK;
  location /.well-known/acme-challenge/ { root /var/www/html; }
  location / { return 301 https://\$host\$request_uri; }
}
EOF
ln -sf /etc/nginx/sites-available/invigil /etc/nginx/sites-enabled/invigil
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
[ -d /etc/letsencrypt/live/$H ] || certbot certonly --webroot -w /var/www/html -d $H -d $LK --agree-tos --register-unsafely-without-email -n
cat >> /etc/nginx/sites-available/invigil <<EOF
server {
  listen 443 ssl; server_name $H;
  ssl_certificate /etc/letsencrypt/live/$H/fullchain.pem; ssl_certificate_key /etc/letsencrypt/live/$H/privkey.pem;
  client_max_body_size 80m;
  location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection \$connection_upgrade; proxy_read_timeout 3600s; }
  location ~ ^/(console|agent|ws)(/|\$) { proxy_pass http://127.0.0.1:8081; proxy_http_version 1.1; proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection \$connection_upgrade; proxy_read_timeout 3600s; }
}
server {
  listen 443 ssl; server_name $LK;
  ssl_certificate /etc/letsencrypt/live/$H/fullchain.pem; ssl_certificate_key /etc/letsencrypt/live/$H/privkey.pem;
  location / { proxy_pass http://127.0.0.1:7880; proxy_http_version 1.1; proxy_set_header Host \$host;
    proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection \$connection_upgrade; proxy_read_timeout 3600s; }
}
EOF
nginx -t && systemctl reload nginx

systemctl daemon-reload
systemctl enable --now invigil-livekit invigil-server
for i in $(seq 1 60); do curl -fs http://127.0.0.1:8080/health/ready >/dev/null && break; sleep 2; done
curl -s http://127.0.0.1:8080/health/ready; echo
echo "SETUP_DONE https://$H"
