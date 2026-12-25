#!/usr/bin/env bash
# Restore binary assets that cannot be committed through the text-only GitHub
# contents API:
#   * fnpack: downloaded from the fnOS public CDN and verified by sha256.
#   * PNG icons: stored as base64 blobs in tools/binaries/icons.json.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FNPACK="$ROOT/tools/fnpack"
FNPACK_URL="${FNPACK_URL:-https://static2.fnnas.com/fnpack/fnpack-1.3.3-linux-amd64}"
FNPACK_SHA256="${FNPACK_SHA256:-1464d6aa9b995ebecb263c5ec60f0f4a7cbf45e0ce887836755fd65abd647d1e}"

mkdir -p "$ROOT/tools" "$ROOT/app/ui/images"

if [ ! -x "$FNPACK" ]; then
    echo "Downloading fnpack from $FNPACK_URL"
    curl -fL --retry 3 --connect-timeout 30 -o "$FNPACK" "$FNPACK_URL"
    chmod +x "$FNPACK"
else
    echo "Using existing fnpack: $FNPACK"
fi
printf '%s  %s\n' "$FNPACK_SHA256" "$FNPACK" | sha256sum -c -

python3 - "$ROOT" <<'PY'
import base64, json, pathlib, sys

root = pathlib.Path(sys.argv[1])
data = json.loads((root / "tools/binaries/icons.json").read_text(encoding="utf-8"))
for rel, key in data["map"].items():
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(base64.b64decode(data["blobs"][key]))
    print("restored", rel)
PY

echo "binaries ready"
