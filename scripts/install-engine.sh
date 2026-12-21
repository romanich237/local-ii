#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
[ "$(uname -m)" = x86_64 ] || { echo "Поддерживается архитектура x86_64."; exit 1; }
target="$PWD/runtime/llama"
if [[ -x "$target/llama-server" ]] && "$target/llama-server" --version 2>&1 | grep -q 'version: 7400'; then exit 0; fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fLSs --retry 3 -o "$tmp/llama.tar.gz" 'https://github.com/ggml-org/llama.cpp/releases/download/b7400/llama-b7400-bin-ubuntu-x64.tar.gz'
echo "1d9db19b6002dd1a86c71730f147b98e7810ab4ecfe874a6ada408dcf6e88801  $tmp/llama.tar.gz" | sha256sum -c -
tar -xzf "$tmp/llama.tar.gz" -C "$tmp"
"$tmp/llama-b7400/llama-server" --version
mkdir -p runtime
mv "$tmp/llama-b7400" "$target.new"
if [[ -e "$target" ]]; then mv "$target" "$target.old.$(date +%s)"; fi
mv "$target.new" "$target"
