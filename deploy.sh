#!/usr/bin/env bash
# 通信室部署到任意 VPS（Debian/Ubuntu）
# 用法：VPS_HOST=你的服务器IP DOMAIN=chat.example.com SETUP_CODE=一串长口令 bash deploy.sh
# 可选：VPS_SSH_PORT（默认 22）、VPS_USER（默认 root）、SSH_PASS（不用 key 时）、CERT_EMAIL（certbot 邮箱）
# 前提：域名 DNS 已加 A 记录 DOMAIN -> VPS_HOST
set -euo pipefail
HOST="${VPS_HOST:?需要 VPS_HOST（服务器 IP 或域名）}"
SSH_PORT="${VPS_SSH_PORT:-22}"
SSH_USER="${VPS_USER:-root}"
DOMAIN="${DOMAIN:?需要 DOMAIN（通信室域名，如 chat.example.com）}"
: "${SETUP_CODE:?需要 SETUP_CODE（首次建群主的一次性口令，自己定一个长的）}"
CERT_EMAIL="${CERT_EMAIL:-admin@$DOMAIN}"

SSH_OPTS="-p $SSH_PORT -o StrictHostKeyChecking=accept-new"
if [ -n "${SSH_PASS:-}" ]; then
  command -v sshpass >/dev/null || { echo "需要 sshpass，或改用 SSH key 登录"; exit 1; }
  SSH="sshpass -p $SSH_PASS ssh $SSH_OPTS"
  SCP="sshpass -p $SSH_PASS scp -P $SSH_PORT -o StrictHostKeyChecking=accept-new"
else
  SSH="ssh $SSH_OPTS"; SCP="scp -P $SSH_PORT -o StrictHostKeyChecking=accept-new"
fi

echo "== 上传 server.js =="
$SSH "$SSH_USER@$HOST" "mkdir -p /opt/communication-room"
$SCP "$(dirname "$0")/server.js" "$SSH_USER@$HOST:/opt/communication-room/server.js"

echo "== 安装 Node（如缺）+ systemd 服务 =="
$SSH "$SSH_USER@$HOST" "bash -s" <<REMOTE
set -e
command -v node >/dev/null || (curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs)
cat > /etc/systemd/system/communication-room.service <<UNIT
[Unit]
Description=Communication Room
After=network.target
[Service]
Environment=PORT=8787
Environment=HOST=127.0.0.1
Environment=SETUP_CODE=$SETUP_CODE
Environment=DATA_FILE=/opt/communication-room/data.json
ExecStart=/usr/bin/node /opt/communication-room/server.js
Restart=always
User=root
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now communication-room
sleep 1
curl -s http://127.0.0.1:8787/api/health; echo
REMOTE

echo "== Nginx 反代 + HTTPS（需 DNS 已生效） =="
$SSH "$SSH_USER@$HOST" "bash -s" <<REMOTE
set -e
command -v nginx >/dev/null || (apt-get update && apt-get install -y nginx)
cat > /etc/nginx/sites-available/communication-room <<NGINX
server {
    listen 80;
    server_name $DOMAIN;
    client_max_body_size 55m;
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host \\\$host;
        proxy_set_header X-Real-IP \\\$remote_addr;
        proxy_buffering off;  # SSE 实时推送
        proxy_read_timeout 3600s;
    }
}
NGINX
ln -sf /etc/nginx/sites-available/communication-room /etc/nginx/sites-enabled/communication-room
nginx -t && systemctl reload nginx
command -v certbot >/dev/null || apt-get install -y certbot python3-certbot-nginx
certbot --nginx -d $DOMAIN --non-interactive --agree-tos -m $CERT_EMAIL --redirect || \
  echo "certbot 失败（多半 DNS 未生效），DNS 生效后重跑：certbot --nginx -d $DOMAIN"
REMOTE

echo "== 完成 =="
echo "打开 https://$DOMAIN ，首次用 SETUP_CODE 建群主："
echo "curl -X POST https://$DOMAIN/api/bootstrap -H 'Content-Type: application/json' -d '{\"name\":\"群主\",\"setupCode\":\"<SETUP_CODE>\"}'"
