#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORKSPACE_ROOT="$(cd "$ROOT_DIR/.." && pwd)"

FRONTEND_DIR="${FRONTEND_DIR:-$WORKSPACE_ROOT/OpenHW-studio-frontend}"
BACKEND_DIR="${BACKEND_DIR:-$WORKSPACE_ROOT/openhw-studio-backend}"
EXAMPLES_DIR="${EXAMPLES_DIR:-$WORKSPACE_ROOT/openhw-studio-examples}"
GATEWAY_DIR="${GATEWAY_DIR:-$BACKEND_DIR/openhw-local-gateway}"

TARGET_OS="${1:-$(uname -s | tr '[:upper:]' '[:lower:]')}"
RES_DIR="$ROOT_DIR/resources"

rm -rf "$RES_DIR"
mkdir -p "$RES_DIR/frontend" "$RES_DIR/backend" "$RES_DIR/gateway"

echo "=== 1. Building Frontend ($FRONTEND_DIR) ==="
pushd "$FRONTEND_DIR" >/dev/null
VITE_API_BASE_URL="/api" \
VITE_PUBLIC_GATEWAY_URL="ws://127.0.0.1:5030/api/network-gateway" \
  NODE_OPTIONS="--max-old-space-size=4096" npm run build
cp -a dist/. "$RES_DIR/frontend/"
git checkout -- public/version.json 2>/dev/null || true
popd >/dev/null

echo "=== 2. Staging Backend ($BACKEND_DIR) ==="
cp -a "$BACKEND_DIR/src" "$RES_DIR/backend/src"
cp "$BACKEND_DIR/package.json" "$RES_DIR/backend/package.json"
if [ -f "$BACKEND_DIR/package-lock.json" ]; then
  cp "$BACKEND_DIR/package-lock.json" "$RES_DIR/backend/package-lock.json"
fi
if [ -d "$BACKEND_DIR/data/libraries" ]; then
  mkdir -p "$RES_DIR/backend/data"
  cp -a "$BACKEND_DIR/data/libraries" "$RES_DIR/backend/data/libraries"
fi
if [ -d "$EXAMPLES_DIR/examples" ]; then
  mkdir -p "$RES_DIR/backend/openhw-studio-examples"
  cp -a "$EXAMPLES_DIR/examples" "$RES_DIR/backend/openhw-studio-examples/examples"
fi
pushd "$RES_DIR/backend" >/dev/null
npm install --omit=dev --no-audit --no-fund
popd >/dev/null

echo "=== 3. Building Unified Gateway ($GATEWAY_DIR) ==="
pushd "$GATEWAY_DIR" >/dev/null
if [ "$TARGET_OS" = "windows" ] || [ "$TARGET_OS" = "win32" ]; then
  GOOS=windows GOARCH=amd64 go build -o "$RES_DIR/gateway/openhw-gw.exe" .
elif [ "$TARGET_OS" = "darwin" ] || [ "$TARGET_OS" = "macos" ]; then
  go build -o "$RES_DIR/gateway/openhw-gw" .
else
  go build -o "$RES_DIR/gateway/openhw-gw" .
fi
cp os_ble_bridge.py virtual_ble_cli.py "$RES_DIR/gateway/"
popd >/dev/null

echo "Staged resources in $RES_DIR:"
du -sh "$RES_DIR/frontend" "$RES_DIR/backend" "$RES_DIR/gateway"

