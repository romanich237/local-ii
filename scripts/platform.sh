#!/usr/bin/env bash
# Общие функции выбора пакетов для Linux. При source нет побочных эффектов.

package_family() {
  local ids=" ${1,,} ${2,,} "
  case "$ids" in
    *" debian "*|*" ubuntu "*) echo apt ;;
    *" arch "*|*" manjaro "*|*" endeavouros "*) echo pacman ;;
    *" suse "*|*" opensuse "*|*" opensuse-leap "*|*" opensuse-tumbleweed "*|*" sles "*) echo zypper ;;
    *" fedora "*|*" rhel "*|*" centos "*|*" rocky "*|*" almalinux "*|*" ol "*|*" amzn "*) echo rpm ;;
    *) return 1 ;;
  esac
}

detect_package_manager() {
  local ID='' ID_LIKE='' PRETTY_NAME='Linux'
  if [[ -r /etc/os-release ]]; then
    # Это системный файл, а не пользовательское содержимое .env.
    source /etc/os-release
  fi
  linux_name="$PRETTY_NAME"
  local family
  family="$(package_family "$ID" "$ID_LIKE")" || family=''
  case "$family" in
    apt) command -v apt-get >/dev/null && { package_manager=apt; return; } ;;
    pacman) command -v pacman >/dev/null && { package_manager=pacman; return; } ;;
    zypper) command -v zypper >/dev/null && { package_manager=zypper; return; } ;;
    rpm)
      if command -v dnf >/dev/null; then package_manager=dnf; return; fi
      if command -v yum >/dev/null; then package_manager=yum; return; fi
      ;;
  esac
  echo "Не поддержан пакетный менеджер для $linux_name. Нужен современный Linux с apt, dnf/yum, pacman или zypper." >&2
  return 1
}

package_install() {
  [[ -n "${package_manager:-}" ]] || detect_package_manager || return 1
  case "$package_manager" in
    apt) DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" ;;
    dnf) dnf -y install "$@" ;;
    yum) yum -y install "$@" ;;
    # Не запускаем полное обновление Arch и не делаем опасное частичное обновление через -Sy.
    pacman) pacman -S --needed --noconfirm "$@" ;;
    zypper) zypper --non-interactive install --no-recommends "$@" ;;
    *) return 1 ;;
  esac
}

platform_arch() {
  case "$1" in
    x86_64|amd64) echo x64 ;;
    aarch64|arm64) echo arm64 ;;
    *) echo "Архитектура $1 не поддерживается (нужен x86_64 или ARM64)." >&2; return 1 ;;
  esac
}

platform_preflight() {
  [[ "$(uname -s)" = Linux ]] || { echo 'Требуется Linux.' >&2; return 1; }
  node_arch="$(platform_arch "$(uname -m)")" || return 1
  [[ -d /run/systemd/system ]] || { echo 'Требуется работающий systemd (OpenRC и другие init пока не поддерживаются).' >&2; return 1; }
  local libc kernel
  kernel="$(uname -r)"
  if [[ "$(printf '%s\n' 4.18 "${kernel%%-*}" | sort -V | head -n1)" != 4.18 ]]; then
    echo 'Требуется ядро Linux 4.18 или новее.' >&2; return 1
  fi
  libc="$(getconf GNU_LIBC_VERSION 2>/dev/null || true)"
  if [[ "$libc" != glibc* ]] || [[ "$(printf '%s\n' 2.28 "${libc#glibc }" | sort -V | head -n1)" != 2.28 ]]; then
    echo 'Node.js 24 требует glibc 2.28 или новее. Alpine/musl и устаревшие дистрибутивы не поддерживаются этим установщиком.' >&2
    return 1
  fi
  detect_package_manager
}

install_base_packages() {
  [[ -n "${package_manager:-}" ]] || detect_package_manager || return 1
  local common=(ca-certificates git git-lfs openssl tar gzip util-linux)
  if ! command -v curl >/dev/null; then common+=(curl); fi
  case "$package_manager" in
    apt)
      apt-get update
      package_install "${common[@]}" xz-utils libgomp1 libstdc++6 iproute2 passwd
      ;;
    dnf|yum) package_install "${common[@]}" xz libgomp libstdc++ iproute shadow-utils ;;
    pacman) package_install "${common[@]}" xz gcc-libs iproute2 shadow ;;
    zypper) package_install "${common[@]}" xz libgomp1 libstdc++6 iproute2 shadow ;;
  esac
}

install_build_packages() {
  [[ -n "${package_manager:-}" ]] || detect_package_manager || return 1
  case "$package_manager" in
    apt) package_install build-essential cmake ;;
    dnf|yum|zypper) package_install gcc gcc-c++ make cmake ;;
    pacman) package_install gcc make cmake ;;
  esac
}

install_nginx_packages() {
  local tls="${1:-no}"
  if ! command -v nginx >/dev/null; then package_install nginx || return 1; fi
  if [[ "$tls" = yes ]] && ! command -v certbot >/dev/null; then
    if ! package_install certbot; then
      if [[ "$package_manager" = zypper ]]; then
        package_install python3-certbot || return 1
      else
        echo 'Certbot не найден в подключённых репозиториях. Подключите подходящий репозиторий (например EPEL для RHEL) либо выберите HTTP/локальный режим.'
        return 1
      fi
    fi
  fi
}
