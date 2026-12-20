#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
if node scripts/verify-model.js 2>/dev/null; then exit 0; fi
file="$(node -p 'JSON.parse(require("fs").readFileSync("models/manifest.json")).file')"
url="$(node -p 'JSON.parse(require("fs").readFileSync("models/manifest.json")).source')"
curl -fLsS --retry 3 "$url" -o "models/$file.part"
expected="$(node -p 'JSON.parse(require("fs").readFileSync("models/manifest.json")).sha256')"
echo "$expected  models/$file.part" | sha256sum -c -
mv "models/$file.part" "models/$file"
node scripts/verify-model.js
