#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo "Запустите через sudo."; exit 1; }
cd "$(dirname "$0")"
export PATH=/opt/cyxapuk-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
bridge=/var/lib/cyxapuk-ai-update
exec 9>/run/lock/cyxapuk-ai-update.lock
if ! flock -n 9; then
  # Запрос из бота во время ручного обновления не должен зациклить path unit.
  if [[ -d "$bridge/requests" ]]; then rm -f -- "$bridge/requests/pending" || true; fi
  echo "Обновление уже выполняется"
  exit 0
fi
# Статус пишет только root. Бот может создать лишь маркер в отдельном каталоге.
result=failed
candidate=""
write_status() {
  [[ -d "$bridge/requests" ]] || return 0
  local tmp
  tmp="$(mktemp "$bridge/.status.XXXXXX")" || return 0
  if printf '{"state":"%s","timestamp":"%s"}\n' "$1" "$(date -u +%FT%TZ)" > "$tmp" &&
     chown root:cyxapuk-ai "$tmp" && chmod 0640 "$tmp"; then
    mv -fT "$tmp" "$bridge/status.json" || rm -f "$tmp"
  else
    rm -f "$tmp"
  fi
}
finish() {
  local rc=$?
  [[ -z "$candidate" ]] || rm -rf "$candidate"
  write_status "$result" || true
  exit "$rc"
}
trap finish EXIT
if [[ -d "$bridge/requests" ]]; then
  rm -f -- "$bridge/requests/pending"
  write_status running
fi
[[ -d .git && -f .env ]] || { echo "Нужен установленный Git-клон."; exit 1; }
[[ "$(git branch --show-current)" == main ]] || { echo "Нужна ветка main."; exit 1; }
[[ "$(git remote get-url origin)" =~ ^https://github.com/romanich237/local-ii(\.git)?$ ]] || { echo "Неподтверждённый origin."; exit 1; }
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || { echo "Есть изменённые отслеживаемые файлы, обновление отменено."; exit 1; }
old="$(git rev-parse HEAD)"
git fetch --no-tags origin main
new="$(git rev-parse FETCH_HEAD)"
[[ "$old" != "$new" ]] || { result=up-to-date; echo "Обновлений нет."; exit 0; }
git merge-base --is-ancestor "$old" "$new" || { echo "Не fast-forward. Требуется ручное решение."; exit 1; }
# Проверка кода без затрагивания работающих процессов и БД.
candidate="$(mktemp -d)"
git archive "$new" | tar -x -C "$candidate"
(cd "$candidate"; npm run check)
port="$(sed -n 's/^API_PORT=//p' .env)"
[[ "$port" =~ ^[0-9]+$ ]] || exit 1
rollback() {
  echo "Обновление не прошло, возвращаем $old"
  set +e
  git reset --hard "$old"
  git lfs pull
  systemctl restart cyxapuk-ai-engine cyxapuk-ai
}
# Модель берётся из LFS, проверяется перед рестартом. .env и БД не отслеживаются.
if ! git merge --ff-only "$new" || ! git lfs pull || ! node scripts/verify-model.js || ! npm run check; then rollback; exit 1; fi
# Системные unit-файлы не обновляем автоматически: изменения прав/ресурсов — вручную.
if ! systemctl restart cyxapuk-ai-engine cyxapuk-ai || ! curl --retry 8 --retry-delay 1 --retry-connrefused -fsS "http://127.0.0.1:$port/health"; then rollback; exit 1; fi
result=installed
echo "Обновлено: $old -> $new"
