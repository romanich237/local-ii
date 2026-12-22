#!/usr/bin/env bash
# Чистая установка или полное удаление только Сухарик AI.
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo 'Запустите через sudo.'; exit 1; }
[[ -d /run/systemd/system ]] || { echo 'Требуется работающий systemd.'; exit 1; }
export PATH=/opt/cyxapuk-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
app=/opt/cyxapuk-ai
data=/var/lib/cyxapuk-ai
bridge=/var/lib/cyxapuk-ai-update
node_home=/opt/cyxapuk-node
echo '1. Полностью удалить и заново установить Сухарик AI'
echo '2. Только удалить Сухарик AI'
echo '0. Отмена'
read -rp 'Выбор [0]: ' choice
case "${choice:-0}" in 1|2) ;; 0) exit 0 ;; *) exit 1 ;; esac
echo 'Будут безвозвратно удалены настройки, ключи API, база, модели, логи PM2, код и локальные движки.'
echo 'Другие проекты, 3x-ui, Nginx, системные пакеты, драйверы и TLS-сертификаты не удаляются.'
if [[ -f "$app/.env" ]] && grep -q '^DB_PATH=' "$app/.env" && ! grep -Fxq 'DB_PATH=/var/lib/cyxapuk-ai/data/state.sqlite' "$app/.env"; then
  echo 'Внимание: обнаружен нестандартный DB_PATH. Внешние каталоги удалите вручную после проверки.'
fi
read -rp 'Для подтверждения напишите DELETE: ' confirm
[[ "$confirm" == DELETE ]] || { echo 'Отменено.'; exit 0; }
# Не удаляем отдельные диски или bind mounts.
for directory in "$app" "$data" "$bridge" "$node_home" /var/www/cyxapuk-ai-acme; do
  if mountpoint -q "$directory"; then echo "Отдельная точка монтирования: $directory. Сначала проверьте её вручную."; exit 1; fi
done
# При чистой установке заранее скачиваем новый клон: отказ сети не удалит текущие данные.
tmp=''
cleanup() { [[ -z "$tmp" ]] || rm -rf --one-file-system -- "$tmp"; }
trap cleanup EXIT
if [[ "$choice" == 1 ]]; then
  tmp="$(mktemp -d /opt/.cyxapuk-reinstall.XXXXXX)"
  git lfs version >/dev/null || { echo 'Установите Git LFS.'; exit 1; }
  git clone --branch main --single-branch https://github.com/romanich237/local-ii.git "$tmp/project"
  (cd "$tmp/project"; git lfs pull)
fi
exec 9>/run/lock/cyxapuk-ai-update.lock
flock -n 9 || { echo 'Обновление выполняется. Дождитесь его завершения.'; exit 1; }
# Останавливаем только принадлежащие проекту units; чужие процессы не трогаем.
units=(cyxapuk-ai-update.timer cyxapuk-ai-update.path cyxapuk-ai-update.service cyxapuk-ai.service cyxapuk-ai-engine.service)
for unit in "${units[@]}"; do
  if [[ "$(systemctl show -p LoadState --value "$unit")" != not-found ]]; then
    systemctl stop "$unit"
    systemctl disable "$unit" 2>/dev/null || true
  fi
done
# Убираем только два именованных виртуальных хоста; проверяем конфигурацию Nginx.
backup="$(mktemp -d)"
configs=(/etc/nginx/conf.d/cyxapuk-ai.conf /etc/nginx/conf.d/cyxapuk-ai-http.conf)
for conf in "${configs[@]}"; do
  if [[ -e "$conf" || -L "$conf" ]]; then mv -- "$conf" "$backup/"; fi
done
if command -v nginx >/dev/null && { ! nginx -t || { systemctl is-active --quiet nginx && ! systemctl reload nginx; }; }; then
  for conf in "$backup"/*; do [[ ! -e "$conf" && ! -L "$conf" ]] || mv -- "$conf" /etc/nginx/conf.d/; done
  rm -rf -- "$backup"
  echo 'Не удалось применить Nginx. Конфигурация возвращена; удаление остановлено.'
  exit 1
fi
rm -rf -- "$backup"
for unit in "${units[@]}"; do rm -f -- "/etc/systemd/system/$unit"; done
rm -f -- /etc/letsencrypt/renewal-hooks/deploy/cyxapuk-ai-nginx /run/cyxapuk-ai-update-drain
systemctl daemon-reload
systemctl reset-failed "${units[@]}" 2>/dev/null || true
cd /
rm -rf --one-file-system -- "$app" "$data" "$bridge" "$node_home" /var/www/cyxapuk-ai-acme
if id cyxapuk-ai >/dev/null 2>&1; then userdel cyxapuk-ai; fi
if getent group cyxapuk-ai >/dev/null; then groupdel cyxapuk-ai; fi
echo 'Сухарик AI удалён.'
if [[ "$choice" == 1 ]]; then
  mv "$tmp/project" "$app"
  # Установщик не должен удерживать блокировку обновления.
  flock -u 9
  cd "$app"
  bash install.sh
fi
