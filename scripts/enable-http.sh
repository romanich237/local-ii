#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo 'Запустите через sudo.'; exit 1; }
cd "$(dirname "$0")/.."
[[ -f .env ]] || { echo 'Сначала установите Сухарик AI.'; exit 1; }
export PATH=/opt/cyxapuk-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
exec 9>/run/lock/cyxapuk-ai-update.lock
flock -n 9 || { echo 'Уже выполняется обновление или изменение сети. Попробуйте позже.'; exit 1; }
source scripts/http-proxy.sh
# Не исполняем содержимое .env как shell-код.
api_port="$(sed -n 's/^API_PORT=//p' .env)"
engine_port="$(sed -n 's/^ENGINE_PORT=//p' .env)"
llama_port="$(sed -n 's/^LLAMA_PORT=//p' .env)"
for port in "$api_port" "$engine_port" "$llama_port"; do
  [[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && (( port >= 1024 && port <= 65535 )) || { echo 'Некорректные порты в .env.'; exit 1; }
done
[[ "$(grep -c '^PUBLIC_URL=' .env)" = 1 ]] || { echo 'В .env должна быть одна строка PUBLIC_URL.'; exit 1; }
curl --noproxy '*' -fsS "http://127.0.0.1:$api_port/health" >/dev/null || { echo 'Сначала запустите API.'; exit 1; }
prompt_http_endpoint "$api_port" "$engine_port" "$llama_port"
backup="$(mktemp .env.http-backup.XXXXXX)"
cp -p .env "$backup"
proxy_created=0
env_changed=0
success=0
cleanup() {
  local code=$?
  trap - EXIT
  if [[ "$success" != 1 ]]; then
    if [[ "$proxy_created" = 1 ]]; then
      rm -f /etc/nginx/conf.d/cyxapuk-ai-http.conf
      nginx -t && systemctl reload nginx || true
    fi
    if [[ "$env_changed" = 1 ]]; then
      mv -f "$backup" .env
      systemctl restart cyxapuk-ai || true
    fi
    echo 'Настройка не завершена. Выполнен откат нового HTTP-входа и PUBLIC_URL.'
  fi
  rm -f "$backup"
  exit "$code"
}
trap cleanup EXIT
configure_http_proxy "$http_ip" "$http_port" "$api_port"
proxy_created=1
# IPv4 и порт уже проверены, значение безопасно для sed.
env_changed=1
sed -i "s|^PUBLIC_URL=.*$|PUBLIC_URL=$public_url|" .env
systemctl restart cyxapuk-ai
curl --noproxy '*' --retry 8 --retry-connrefused --retry-delay 1 -fsS -H "Host: $http_ip" "http://127.0.0.1:$http_port/health"
success=1
echo
echo "Готово. API и документация в боте: $public_url/v1"
echo "Прежняя конфигурация HTTPS, сертификаты и внутренние порты не изменены."
echo "При необходимости разрешите TCP $http_port только доверенным IP в firewall."
