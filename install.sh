#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo "Запустите: sudo bash install.sh"; exit 1; }
[[ "${GPU_MODE:-auto}" == auto || "${GPU_MODE:-auto}" == cpu ]] || { echo 'GPU_MODE: auto или cpu'; exit 1; }
source_dir="$(cd "$(dirname "$0")" && pwd)"
app=/opt/cyxapuk-ai
if [[ "$source_dir" != "$app" ]]; then
  [[ ! -e "$app" ]] || { echo "$app уже существует. Используйте его установщик либо update.sh."; exit 1; }
  mkdir -p "$app"
  cp -a "$source_dir/." "$app/"
  exec bash "$app/install.sh"
fi
cd "$app"
[[ ! -e .env ]] || { echo "Конфигурация уже существует. Для обновления: sudo ./update.sh. Для восстановления — README.md."; exit 1; }
source scripts/platform.sh
source scripts/nginx-platform.sh
platform_preflight
echo "Сухарик AI — подготовка $linux_name ($node_arch)"
install_base_packages
node_version=v24.12.0
node_home=/opt/cyxapuk-node
if ! "$node_home/bin/node" -e 'process.exit(Number(process.versions.node.split(".")[0])===24?0:1)' 2>/dev/null; then
  tmp="$(mktemp -d)"
  curl -fLSs --retry 3 "https://nodejs.org/dist/$node_version/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  name="node-$node_version-linux-$node_arch.tar.xz"
  curl -fLSs --retry 3 "https://nodejs.org/dist/$node_version/$name" -o "$tmp/$name"
  (cd "$tmp"; grep -F "  $name" SHASUMS256.txt | sha256sum -c -)
  mkdir -p "$node_home"
  tar -xJf "$tmp/$name" --strip-components=1 -C "$node_home"
  rm -rf "$tmp"
  "$node_home/bin/node" --version
fi
export PATH="$node_home/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
node --version
if [[ ! -x "$node_home/bin/pm2" ]]; then npm install --global --prefix "$node_home" pm2@6.0.13; fi
if [[ -d .git ]]; then git lfs install --local; git lfs pull; fi
node scripts/verify-model.js
echo "Условия распространяются на предустановленную модель Gemma: https://ai.google.dev/gemma/terms"
read -rp 'Принимаете условия предустановленной модели Gemma? [y/N]: ' terms
[[ "${terms,,}" = y ]] || { echo "Установка отменена."; exit 1; }
bash scripts/install-engine.sh
npm run check
read -rp 'Токен Telegram-бота (ввод скрыт; пусто — без бота): ' -s bot_token
echo
if [[ -n "$bot_token" ]]; then
  [[ "$bot_token" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || { echo "Некорректный токен."; exit 1; }
  read -rp 'Telegram ID администраторов через запятую: ' admins
  [[ "$admins" =~ ^[0-9]+(,[0-9]+)*$ ]] || { echo "Некорректные ID."; exit 1; }
else admins=""; fi
echo "1. Автоматически выбрать свободный локальный порт (по умолчанию)"
echo "2. Указать порт вручную"
read -rp 'Выбор [1]: ' port_choice
case "${port_choice:-1}" in
  1) api_port="$(node scripts/ports.js random)" ;;
  2) read -rp 'Локальный порт (1024–65535): ' api_port; node scripts/ports.js "$api_port" || { echo "Порт недоступен."; exit 1; } ;;
  *) exit 1 ;;
esac
engine_port="$(node scripts/ports.js random "$api_port")"
llama_port="$(node scripts/ports.js random "$api_port" "$engine_port")"
echo "Локальные порты: API $api_port, шлюз $engine_port, llama.cpp $llama_port"
echo '1. HTTPS через Nginx на 443 (по умолчанию)'
echo '2. HTTPS через Nginx на другом порту'
echo '3. Только локальный доступ (существующий прокси можно настроить вручную)'
echo '4. HTTP по IPv4 через Nginx (без домена и сертификата)'
read -rp 'Выбор [1]: ' publication
domain=""
public_port=""
public_url="http://127.0.0.1:$api_port"
case "${publication:-1}" in
  1|2)
    if [[ "${publication:-1}" = 1 ]]; then public_port=443; else read -rp 'Внешний TLS-порт (1024–65535): ' public_port; [[ "$public_port" =~ ^[0-9]{4,5}$ ]] && (( 10#$public_port >= 1024 && 10#$public_port <= 65535 )) || exit 1; fi
    [[ "$public_port" != "$api_port" && "$public_port" != "$engine_port" && "$public_port" != "$llama_port" ]] || { echo 'Выберите другой порт.'; exit 1; }
    read -rp 'Домен API (DNS должен указывать на сервер): ' domain
    [[ "$domain" =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$ ]] || { echo "Некорректный домен."; exit 1; }
    domain="${domain,,}"
    # Не останавливаем существующий VPN или любой другой слушатель.
    for port in 80 "$public_port"; do
      listeners="$(ss -H -ltnp "sport = :$port" || true)"
      if [[ -n "$listeners" ]] && grep -v 'nginx' <<<"$listeners" | grep -q .; then
        echo "Порт $port уже занят не Nginx; выберите локальный режим или другой порт/прокси."
        exit 1
      fi
    done
    install_nginx_packages yes
    check_nginx_policy
    prepare_nginx_conf_dir
    nginx_dump="$(nginx -T 2>&1)"
    if grep -E '^[[:space:]]*server_name[[:space:]]' <<<"$nginx_dump" | tr ';' ' ' | grep -Fqw "$domain"; then echo 'Домен уже настроен в Nginx. Выберите локальный режим.'; exit 1; fi
    public_url="https://$domain"
    [[ "$public_port" = 443 ]] || public_url="$public_url:$public_port"
    ;;
  3) ;;
  4)
    source scripts/http-proxy.sh
    prompt_http_endpoint "$api_port" "$engine_port" "$llama_port"
    configure_http_proxy "$http_ip" "$http_port" "$api_port"
    ;;
  *) exit 1 ;;
esac

if [[ -n "$domain" ]]; then
  conf="/etc/nginx/conf.d/cyxapuk-ai.conf"
  [[ ! -e "$conf" ]] || { echo "$conf уже существует."; exit 1; }
  mkdir -p /var/www/cyxapuk-ai-acme
  # Временный HTTP vhost отдаёт только ACME, API по HTTP не доступен.
  cat > "$conf" <<NGINX
server {
    listen 80;
    server_name $domain;
    location /.well-known/acme-challenge/ { root /var/www/cyxapuk-ai-acme; }
    location / { return 404; }
}
NGINX
  if ! nginx_apply; then rm -f "$conf"; nginx -t && systemctl reload nginx || true; exit 1; fi
  read -rp 'Email для Let’s Encrypt: ' ssl_email
  if ! certbot certonly --webroot -w /var/www/cyxapuk-ai-acme -d "$domain" --agree-tos --non-interactive -m "$ssl_email"; then
    rm -f "$conf"; nginx -t && systemctl reload nginx || true; echo 'Не удалось получить сертификат. Проверьте DNS и порт 80.'; exit 1
  fi
  cat > "$conf" <<NGINX
server {
    listen 80;
    server_name $domain;
    location /.well-known/acme-challenge/ { root /var/www/cyxapuk-ai-acme; }
    location / { return 404; }
}
server {
    listen $public_port ssl;
    server_name $domain;
    ssl_certificate /etc/letsencrypt/live/$domain/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$domain/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size 2m;
    access_log off;
    location / {
        proxy_pass http://127.0.0.1:$api_port;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header Connection "";
        proxy_read_timeout 2200s;
        proxy_send_timeout 30s;
    }
}
NGINX
  if ! nginx_apply; then rm -f "$conf"; nginx -t && systemctl reload nginx || true; exit 1; fi
  mkdir -p /etc/letsencrypt/renewal-hooks/deploy
  if [[ ! -e /etc/letsencrypt/renewal-hooks/deploy/cyxapuk-ai-nginx ]]; then
    printf '#!/bin/sh\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\nnginx -t && systemctl reload nginx\n' > /etc/letsencrypt/renewal-hooks/deploy/cyxapuk-ai-nginx
    chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/cyxapuk-ai-nginx
  fi
fi

id cyxapuk-ai >/dev/null 2>&1 || useradd --system --home-dir /var/lib/cyxapuk-ai --shell /usr/sbin/nologin cyxapuk-ai
install -d -m 0750 -o cyxapuk-ai -g cyxapuk-ai /var/lib/cyxapuk-ai /var/lib/cyxapuk-ai/data /var/lib/cyxapuk-ai/pm2
chmod 0755 "$app"
chmod -R a+rX backend models docs runtime scripts deploy
chmod a+r package.json ecosystem.config.cjs
secret="$(openssl rand -hex 32)"
umask 027
cat > .env <<ENV
API_PORT=$api_port
ENGINE_PORT=$engine_port
LLAMA_PORT=$llama_port
PUBLIC_URL=$public_url
BOT_TOKEN=$bot_token
ADMIN_IDS=$admins
ENGINE_SECRET=$secret
DB_PATH=/var/lib/cyxapuk-ai/data/state.sqlite
LLAMA_BIN=/opt/cyxapuk-ai/runtime/llama/llama-server
GPU_MODE=${GPU_MODE:-auto}
GPU_LAYERS=999
LLAMA_GPU_BIN=/opt/cyxapuk-ai/runtime/llama-gpu/llama-server
CONTEXT_SIZE=2048
MAX_OUTPUT_TOKENS=256
MAX_QUEUE=8
API_RATE_LIMIT=60
API_KEY_CONCURRENCY=2
DEFAULT_DAILY_LIMIT=100
MIN_AVAILABLE_MB=400
IDLE_SECONDS=300
MODEL_START_TIMEOUT_MS=90000
GENERATION_TIMEOUT_MS=240000
WHISPER_BIN=
PIPER_BIN=
OLLAMA_PORT=11434
OLLAMA_EMBED_MODELS=
JOB_WEBHOOK_URL=
JOB_WEBHOOK_SECRET=
TZ=Europe/Moscow
ENV
chown root:cyxapuk-ai .env
chmod 0640 .env
# Переносим исходные веса из Git в удаляемое хранилище данных.
node scripts/verify-model.js
chmod 0755 install.sh update.sh scripts/*.sh
install -m 0644 deploy/*.service deploy/*.timer /etc/systemd/system/
systemctl daemon-reload
if ! bash scripts/enable-gpu.sh --prepare; then
  echo 'Проверка GPU завершилась ошибкой. Установка продолжится в CPU-режиме.'
fi
systemctl enable --now cyxapuk-ai-engine cyxapuk-ai
curl --retry 8 --retry-connrefused --retry-delay 1 -fsS "http://127.0.0.1:$api_port/health"
echo
if [[ -d .git ]] && [[ "$(git branch --show-current)" = main ]] && [[ "$(git remote get-url origin 2>/dev/null || true)" =~ ^https://github.com/romanich237/local-ii(\.git)?$ ]]; then
  if ! bash scripts/enable-bot-updates.sh; then
    echo "Обновление через бота не включено. После проверки прав запустите sudo bash scripts/enable-bot-updates.sh."
  fi
  read -rp 'Включить автообновление из origin/main каждые 5 минут? [Y/n]: ' autoupdate
  if [[ "${autoupdate,,}" != n ]]; then systemctl enable --now cyxapuk-ai-update.timer; fi
else
  echo 'Автообновление не включено: нужен Git-клон romanich237/local-ii, ветка main.'
fi
if [[ "${publication:-1}" = 4 ]]; then
  curl --noproxy '*' --retry 5 --retry-connrefused --retry-delay 1 -fsS -H "Host: $http_ip" "http://127.0.0.1:$http_port/health"
  echo
  echo "Для доступа из другой сети разрешите TCP $http_port только доверенным IP в firewall при необходимости."
fi
echo "Готово. API: $public_url/v1"
echo "Откройте своего Telegram-бота и отправьте /start."
