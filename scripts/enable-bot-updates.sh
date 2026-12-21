#!/usr/bin/env bash
set -Eeuo pipefail
export PATH=/opt/cyxapuk-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/bin
[[ $EUID == 0 ]] || { echo "Запустите через sudo."; exit 1; }
cd "$(dirname "$0")/.."
[[ "$(pwd -P)" == /opt/cyxapuk-ai && -d .git && -f .env ]] || { echo "Нужен установленный официальный Git-клон в /opt/cyxapuk-ai."; exit 1; }
[[ "$(git branch --show-current)" == main && "$(git remote get-url origin)" =~ ^https://github.com/romanich237/local-ii(\.git)?$ ]] || { echo "Не подтверждён origin/main."; exit 1; }
id cyxapuk-ai >/dev/null
# Действующий бот не должен иметь возможности подменить обновляющий код или Git.
for item in . .git update.sh scripts/enable-bot-updates.sh deploy/cyxapuk-ai-update.path; do
  [[ ! -L "$item" && "$(stat -c %u "$item")" == 0 ]] || { echo "Небезопасный владелец: $item"; exit 1; }
  mode="$(stat -c %a "$item")"
  (( (8#$mode & 8#022) == 0 )) || { echo "Небезопасные права: $item"; exit 1; }
done
install -d -m 0750 -o root -g cyxapuk-ai /var/lib/cyxapuk-ai-update
install -d -m 0770 -o root -g cyxapuk-ai /var/lib/cyxapuk-ai-update/requests
install -m 0644 deploy/cyxapuk-ai-update.path /etc/systemd/system/cyxapuk-ai-update.path
systemctl daemon-reload
systemctl enable --now cyxapuk-ai-update.path
echo "Управление обновлениями через Telegram включено."
