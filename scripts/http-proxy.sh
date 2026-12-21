#!/usr/bin/env bash
# Общие функции установки HTTP-входа. Вызываются только установщиком и enable-http.sh.
source "$(dirname "${BASH_SOURCE[0]}")/platform.sh"
source "$(dirname "${BASH_SOURCE[0]}")/nginx-platform.sh"

http_endpoint_valid() {
  node -e '
    const { isIPv4 } = require("node:net");
    const [ip, port] = process.argv.slice(1);
    const first = Number(ip.split(".")[0]);
    const validPort = /^(80|[1-9][0-9]{3,4})$/.test(port)
      && (Number(port) === 80 || (Number(port) >= 1024 && Number(port) <= 65535));
    process.exit(isIPv4(ip) && first > 0 && first < 224 && first !== 127 && validPort ? 0 : 1);
  ' -- "$1" "$2"
}

prompt_http_endpoint() {
  read -rp 'IPv4-адрес сервера (без http:// и порта): ' http_ip
  read -rp 'Внешний HTTP-порт (80 или 1024–65535) [8080]: ' http_port
  http_port="${http_port:-8080}"
  if ! http_endpoint_valid "$http_ip" "$http_port"; then
    echo 'Некорректный IPv4 или HTTP-порт. Допустимы 80 либо 1024–65535.'
    return 1
  fi
  for port in "$@"; do
    if [[ "$http_port" = "$port" ]]; then
      echo 'Публичный порт не должен совпадать с внутренними портами.'
      return 1
    fi
  done
  public_url="http://$http_ip"
  [[ "$http_port" = 80 ]] || public_url="$public_url:$http_port"
  echo "API: $public_url/v1"
  echo 'Внимание: HTTP не шифрует ключи и данные. Рекомендуется закрытая сеть/VPN или ограничение IP в firewall.'
  read -rp 'Продолжить без HTTPS? [y/N]: ' http_confirm
  [[ "${http_confirm,,}" = y ]] || { echo 'Настройка отменена.'; return 1; }
}

render_http_config() {
  local ip="$1" port="$2" api_port="$3"
  cat <<NGINX
# Сухарик AI: HTTP без TLS. Внутренние сервисы остаются на loopback.
server {
    listen $port;
    server_name $ip;
    if (\$host != $ip) { return 444; }
    client_max_body_size 32k;
    access_log off;
    location / {
        proxy_pass http://127.0.0.1:$api_port;
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header Connection "";
        proxy_read_timeout 2200s;
        proxy_send_timeout 30s;
    }
}
NGINX
}

configure_http_proxy() {
  local ip="$1" port="$2" api_port="$3" conf=/etc/nginx/conf.d/cyxapuk-ai-http.conf
  local listeners dump
  http_endpoint_valid "$ip" "$port" || { echo 'Некорректный HTTP-адрес.'; return 1; }
  [[ "$api_port" =~ ^[1-9][0-9]{3,4}$ ]] && (( api_port >= 1024 && api_port <= 65535 )) && [[ "$port" != "$api_port" ]] || return 1
  [[ ! -e "$conf" && ! -L "$conf" ]] || { echo "HTTP-вход уже настроен: $conf. Существующий файл не изменён."; return 1; }
  listeners="$(ss -H -ltnp "sport = :$port" || true)"
  if [[ -n "$listeners" ]] && { [[ "$port" != 80 ]] || grep -v 'nginx' <<<"$listeners" | grep -q .; }; then
    echo "Порт $port уже занят. Выберите другой HTTP-порт."
    return 1
  fi
  if ! command -v nginx >/dev/null 2>&1; then
    # При установке пакет nginx запускает стандартный HTTP-сайт на 80.
    # Не пытаемся запускать его поверх чужого сервиса.
    if [[ -n "$(ss -H -ltnp 'sport = :80' || true)" ]]; then
      echo 'Nginx не установлен, а порт 80 занят. Настройте существующий прокси или освободите порт самостоятельно.'
      return 1
    fi
    install_nginx_packages no || return 1
  fi
  check_nginx_policy || return 1
  prepare_nginx_conf_dir || return 1
  dump="$(nginx -T 2>&1)" || { echo 'Текущая конфигурация Nginx не проходит проверку.'; return 1; }
  if grep -E '^[[:space:]]*server_name[[:space:]]' <<<"$dump" | tr ';' ' ' | grep -Fqw "$ip"; then
    echo "IPv4 $ip уже указан в server_name Nginx. Существующая конфигурация не изменена."
    return 1
  fi
  (umask 022; set -o noclobber; render_http_config "$ip" "$port" "$api_port" > "$conf") || return 1
  if nginx_apply; then return 0; fi
  rm -f "$conf"
  if systemctl is-active --quiet nginx; then
    nginx -t && systemctl reload nginx || true
  fi
  echo 'Не удалось применить HTTP-вход. Новый файл удалён; другие конфигурации не изменены.'
  return 1
}
