#!/usr/bin/env bash
# Общая подготовка Nginx для HTTP и HTTPS на разных дистрибутивах.

nginx_apply() {
  nginx -t || return 1
  if systemctl is-active --quiet nginx; then
    systemctl reload nginx
  else
    systemctl enable --now nginx
  fi
}

prepare_nginx_conf_dir() {
  local dump main=/etc/nginx/nginx.conf backup answer
  mkdir -p /etc/nginx/conf.d
  dump="$(nginx -T 2>&1)" || { echo 'Текущая конфигурация Nginx не проходит проверку.'; return 1; }
  # Пакеты Nginx некоторых дистрибутивов (например Arch) не подключают conf.d.
  if grep -Eq '^[[:space:]]*include[[:space:]]+(/etc/nginx/)?conf\.d/\*\.conf[[:space:]]*;' <<<"$dump"; then return 0; fi
  echo 'В Nginx не подключена /etc/nginx/conf.d/*.conf.'
  if [[ ! -f "$main" || -L "$main" ]] || [[ "$(grep -Ec '^[[:space:]]*http[[:space:]]*\{[[:space:]]*$' "$main" || true)" != 1 ]]; then
    echo 'Добавьте include /etc/nginx/conf.d/*.conf; внутрь блока http в nginx.conf и повторите установку.'
    return 1
  fi
  read -rp 'Добавить только эту строку в блок http (с резервной копией)? [y/N]: ' answer
  [[ "${answer,,}" = y ]] || return 1
  backup="$(mktemp /etc/nginx/nginx.conf.cyxapuk-ai.XXXXXX)"
  cp -p "$main" "$backup"
  if ! sed -i '/^[[:space:]]*http[[:space:]]*{[[:space:]]*$/a\    include /etc/nginx/conf.d/*.conf;' "$main" || ! nginx -t; then
    mv -f "$backup" "$main"
    return 1
  fi
  echo "Добавлена строка include. Резервная копия: $backup"
}

check_nginx_policy() {
  if command -v getenforce >/dev/null && [[ "$(getenforce)" = Enforcing ]] && command -v getsebool >/dev/null; then
    local network
    network="$(getsebool httpd_can_network_connect 2>/dev/null || true)"
    if [[ "$network" = *'--> off' ]]; then
      echo 'SELinux блокирует сетевые подключения Nginx к локальному API.'
      echo 'Разрешите проксирование согласно вашей политике SELinux (см. README) или выберите локальный режим.'
      return 1
    fi
    echo 'SELinux активен: убедитесь, что выбранный порт разрешён для HTTP-сервиса вашей политикой.'
  fi
}
