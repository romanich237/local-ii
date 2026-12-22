#!/usr/bin/env bash
# Устанавливает отдельный GPU-движок. CPU-движок, драйверы и сетевые настройки не заменяются.
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo 'Запустите через sudo.'; exit 1; }
cd "$(dirname "$0")/.."
export PATH=/opt/cyxapuk-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
source scripts/platform.sh
target="$PWD/runtime/llama-gpu"
service_user=cyxapuk-ai
prepare="${1:-}"
[[ -z "$prepare" || "$prepare" == --prepare ]] || { echo 'Использование: enable-gpu.sh [--prepare]'; exit 1; }
if [[ "${GPU_MODE:-auto}" == cpu ]]; then echo 'GPU отключён. Используется CPU.'; exit 0; fi

hardware=no
# Проверяем устройства, реально доступные Linux (включая GPU passthrough на VPS).
for device in /dev/dri/renderD* /dev/nvidia[0-9]*; do
  [[ -c "$device" ]] && hardware=yes
done
# Если драйвер ещё не предоставил render node, видим сам PCI-адаптер.
for device in /sys/bus/pci/devices/*; do
  [[ -r "$device/class" && -r "$device/vendor" ]] || continue
  case "$(cat "$device/class"):$(cat "$device/vendor")" in
    0x03*:0x10de|0x03*:0x1002|0x03*:0x8086|0x12*:0x10de|0x12*:0x1002|0x12*:0x8086) hardware=yes ;;
  esac
done
if [[ "$hardware" != yes ]]; then
  echo 'Доступная видеокарта не найдена. Используется CPU.'
  exit 0
fi
echo 'Обнаружено графическое устройство. Проверяем совместимость с llama.cpp.'
id "$service_user" >/dev/null 2>&1 || { echo 'Сначала установите проект.'; exit 1; }
# Доступ только к стандартным группам GPU-устройств, без root и chmod 777.
for device in /dev/dri/renderD* /dev/nvidia[0-9]* /dev/nvidiactl; do
  [[ -c "$device" ]] || continue
  group="$(stat -c %G "$device")"
  case "$group" in
    render|video) if ! id -nG "$service_user" | tr ' ' '\n' | grep -Fxq "$group"; then usermod -aG "$group" "$service_user"; fi ;;
  esac
done
probe() {
  runuser -u "$service_user" -- "$(command -v node)" "$PWD/scripts/probe-gpu.js" "$1"
}
finish_gpu() {
  echo 'GPU-движок доступен. Текстовые модели смогут использовать видеокарту.'
  if [[ "$prepare" != --prepare ]]; then
    systemctl restart cyxapuk-ai-engine
    echo 'Движок перезапущен.'
  fi
}
if [[ -x "$target/llama-server" ]] && probe "$target/llama-server"; then finish_gpu; exit 0; fi
if [[ "$(platform_arch "$(uname -m)")" != x64 ]]; then
  echo 'Готовая сборка Vulkan b7400 доступна только для x86_64. Используется CPU; на ARM64 можно указать собственную GPU-сборку через LLAMA_GPU_BIN.'
  exit 0
fi
# Только загрузчик Vulkan. Драйверы и ядро ОС остаются без изменений.
if ! ldconfig -p 2>/dev/null | grep 'libvulkan.so.1' >/dev/null; then
  detect_package_manager || exit 1
  case "$package_manager" in
    apt) loader=libvulkan1 ;;
    dnf|yum) loader=vulkan-loader ;;
    pacman) loader=vulkan-icd-loader ;;
    zypper) loader=libvulkan1 ;;
  esac
  if ! package_install "$loader"; then echo 'Загрузчик Vulkan недоступен. Используется CPU.'; exit 0; fi
fi
mkdir -p runtime
tmp="$(mktemp -d "$PWD/runtime/.gpu.XXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
chmod 0755 "$tmp"
archive="$tmp/llama.tar.gz"
if ! curl -fLSs --retry 2 --connect-timeout 10 --max-time 180 -o "$archive" 'https://github.com/ggml-org/llama.cpp/releases/download/b7400/llama-b7400-bin-ubuntu-vulkan-x64.tar.gz' ||
   ! echo "40e0af9456bbb68508935da745771c30161ce9c071a04b23e22162b39d652cf2  $archive" | sha256sum -c - ||
   ! tar -xzf "$archive" -C "$tmp"; then
  echo 'Не удалось получить проверенный GPU-движок. Используется CPU.'
  exit 0
fi
candidate="$tmp/llama-b7400"
if ! probe "$candidate/llama-server"; then
  echo 'Совместимый GPU не доступен через Vulkan. Проверьте драйвер, ICD и права на устройства. Используется CPU.'
  exit 0
fi
# Не удаляем прежнюю сборку до проверки новой.
if [[ -e "$target" ]]; then mv "$target" "$target.old.$(date +%s)"; fi
mv "$candidate" "$target"
finish_gpu
