#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
source scripts/platform.sh
arch="$(platform_arch "$(uname -m)")"
target="$PWD/runtime/llama"

valid_engine() {
  local output
  [[ -x "$1" ]] || return 1
  output="$("$1" --version 2>&1)" || return 1
  grep -Fq 'version: 7400' <<<"$output"
}

if valid_engine "$target/llama-server"; then exit 0; fi

mkdir -p runtime
# На VPS /tmp может быть маленьким tmpfs. Сборку размещаем на диске.
tmp="$(mktemp -d "$PWD/runtime/.engine.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
candidate=''
if [[ "$arch" = x64 ]]; then
  echo 'Проверяем готовый CPU-движок llama.cpp b7400.'
  curl -fLSs --retry 3 -o "$tmp/llama.tar.gz" 'https://github.com/ggml-org/llama.cpp/releases/download/b7400/llama-b7400-bin-ubuntu-x64.tar.gz'
  echo "1d9db19b6002dd1a86c71730f147b98e7810ab4ecfe874a6ada408dcf6e88801  $tmp/llama.tar.gz" | sha256sum -c -
  tar -xzf "$tmp/llama.tar.gz" -C "$tmp"
  if valid_engine "$tmp/llama-b7400/llama-server"; then
    candidate="$tmp/llama-b7400"
  else
    echo 'Готовый бинарник несовместим с системными библиотеками. Собираем движок под текущий Linux.'
  fi
fi

if [[ -z "$candidate" ]]; then
  echo 'Сборка llama.cpp b7400 для текущей архитектуры (один поток, может занять длительное время).'
  install_build_packages
  # Закреплённая исходная версия, SHA-256 архива проверен до распаковки.
  curl -fLSs --retry 3 -o "$tmp/source.tar.gz" 'https://github.com/ggml-org/llama.cpp/archive/refs/tags/b7400.tar.gz'
  echo "f7945a767f18b0ab42a5edb55dff308a24be2ad00be4b1b16b9af9101ff70c5a  $tmp/source.tar.gz" | sha256sum -c -
  tar -xzf "$tmp/source.tar.gz" -C "$tmp"
  cmake -S "$tmp/llama.cpp-b7400" -B "$tmp/build" \
    -DCMAKE_BUILD_TYPE=Release -DLLAMA_BUILD_NUMBER=7400 -DLLAMA_BUILD_COMMIT=0759b09c9 \
    -DBUILD_SHARED_LIBS=OFF -DGGML_BACKEND_DL=OFF -DGGML_NATIVE=ON -DGGML_RPC=OFF \
    -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF \
    -DLLAMA_BUILD_TOOLS=ON -DLLAMA_BUILD_SERVER=ON
  cmake --build "$tmp/build" --config Release --target llama-server --parallel 1
  candidate="$tmp/portable"
  mkdir -p "$candidate"
  install -m 0755 "$tmp/build/bin/llama-server" "$candidate/llama-server"
  install -m 0644 "$tmp/llama.cpp-b7400/LICENSE" "$candidate/LICENSE"
  if ! valid_engine "$candidate/llama-server"; then
    echo 'Не удалось проверить собранный движок.'
    exit 1
  fi
fi

"$candidate/llama-server" --version
# Не удаляем прежнюю рабочую версию, пока новая не проверена.
if [[ -e "$target" ]]; then mv "$target" "$target.old.$(date +%s)"; fi
mv "$candidate" "$target"
