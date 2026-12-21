#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo 'Запустите через sudo.'; exit 1; }
cd "$(dirname "$0")/.."
port="$(sed -n 's/^API_PORT=//p' .env)"
[[ "$port" =~ ^[0-9]{4,5}$ ]] || { echo 'Не удалось определить порт API.'; exit 1; }
command -v nginx >/dev/null || { echo 'Nginx отсутствует. Настройте используемый прокси самостоятельно.'; exit 1; }
nginx -t
files=()
backups=()
rollback() {
  local i
  for i in "${!files[@]}"; do cp -p -- "${backups[i]}" "${files[i]}"; done
  nginx -t && systemctl reload nginx || true
}
for conf in /etc/nginx/conf.d/cyxapuk-ai.conf /etc/nginx/conf.d/cyxapuk-ai-http.conf; do
  [[ -f "$conf" && ! -L "$conf" ]] || continue
  grep -Fq "proxy_pass http://127.0.0.1:$port;" "$conf" || { echo "Пропущен $conf: чужой порт."; continue; }
  number="$(grep -Ec '^[[:space:]]*client_max_body_size[[:space:]]+32k[[:space:]]*;' "$conf" || true)"
  if [[ "$number" != 1 ]]; then echo "Пропущен $conf: лимит уже изменён или конфигурация нестандартная."; continue; fi
  backup="$(mktemp "$conf.audio-backup.XXXXXX")"
  cp -p -- "$conf" "$backup"
  files+=("$conf"); backups+=("$backup")
  if ! sed -i -E 's/^([[:space:]]*client_max_body_size[[:space:]]+)32k([[:space:]]*;)/\12m\2/' "$conf"; then rollback; exit 1; fi
done
if (( ${#files[@]} == 0 )); then echo 'Не найдено подходящей конфигурации. При необходимости задайте client_max_body_size 2m в своём прокси.'; exit 0; fi
if ! nginx -t || ! systemctl reload nginx; then rollback; exit 1; fi
echo 'Лимит аудиозагрузки установлен в 2 МБ только для конфигураций Сухарик AI. Лимит JSON внутри API остался 32 КиБ.'
