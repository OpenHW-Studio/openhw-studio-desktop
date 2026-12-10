#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORKSPACE_ROOT="$(cd "$ROOT_DIR/.." && pwd)"

FRONTEND_DIR="${FRONTEND_DIR:-$WORKSPACE_ROOT/OpenHW-studio-frontend}"
FRONTEND_DIST_DIR="${FRONTEND_DIST_DIR:-}"
BACKEND_DIR="${BACKEND_DIR:-$WORKSPACE_ROOT/openhw-studio-backend}"
EXAMPLES_DIR="${EXAMPLES_DIR:-$WORKSPACE_ROOT/openhw-studio-examples}"
GATEWAY_DIR="${GATEWAY_DIR:-$BACKEND_DIR/openhw-local-gateway}"

TARGET_OS="${1:-$(uname -s | tr '[:upper:]' '[:lower:]')}"
RES_DIR="$ROOT_DIR/resources"

rm -rf "$RES_DIR"
mkdir -p "$RES_DIR/frontend" "$RES_DIR/backend" "$RES_DIR/gateway" "$RES_DIR/cli"

if [ -n "$FRONTEND_DIST_DIR" ] && [ -d "$FRONTEND_DIST_DIR" ]; then
  echo "=== 1. Copying Prebuilt Frontend ($FRONTEND_DIST_DIR) ==="
  cp -a "$FRONTEND_DIST_DIR/." "$RES_DIR/frontend/"
else
  echo "=== 1. Building Frontend ($FRONTEND_DIR) ==="
  pushd "$FRONTEND_DIR" >/dev/null
  VITE_API_BASE_URL="/api" \
  VITE_PUBLIC_GATEWAY_URL="ws://127.0.0.1:5030/api/network-gateway" \
  VITE_COMPILE_ASSET_BASE="${VITE_COMPILE_ASSET_BASE:-/compile-assets}" \
  VITE_DOCS_URL="${VITE_DOCS_URL:-https://openhw-studio.fossee.in/docs}" \
  VITE_EXAMPLES_BASE_URL="${VITE_EXAMPLES_BASE_URL:-/api/examples}" \
    NODE_OPTIONS="--max-old-space-size=4096" npm run build
  cp -a dist/. "$RES_DIR/frontend/"
  git checkout -- public/version.json 2>/dev/null || true
  popd >/dev/null
fi

# In-browser compiler assets: bundled into the app (compile-assets/) so
# browser-mode compiles work offline instead of downloading the WASM
# toolchain/packs/libraries from the Pages mirror at runtime. Native
# board cores remain opt-in downloads (Settings "Compiler Pack").
# Skipped when the frontend dist already carries them (release workflow
# stages them in prepare_frontend) or SKIP_WASM_ASSETS=1.
if [ "${SKIP_WASM_ASSETS:-0}" = "1" ]; then
  echo "=== Skipping WASM assets (SKIP_WASM_ASSETS=1) ==="
elif [ -f "$RES_DIR/frontend/compile-assets/manifests/fqbns.json" ]; then
  echo "=== WASM assets already present in frontend dist — skipping ==="
else
  WASM_OUT_DIR="$RES_DIR/frontend/compile-assets" \
    bash "$ROOT_DIR/scripts/stage-wasm-assets.sh" ${WASM_COMPILER_DIR:+"$WASM_COMPILER_DIR"}
fi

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
else
  go build -o "$RES_DIR/gateway/openhw-gw" .
fi
for f in os_ble_bridge.py virtual_ble_cli.py; do
  if [ -f "$f" ]; then
    cp "$f" "$RES_DIR/gateway/"
  fi
done
popd >/dev/null

echo "=== 4. Staging pinned arduino-cli binary (resources/cli) ==="
# Ships the CLI binary itself (~tens of MB). Board cores are NOT staged:
# they are several GB and installed on demand by the app ("Compiler Pack"
# in Settings), into userData. See scripts/stage-cli.sh.
bash "$ROOT_DIR/scripts/stage-cli.sh" "$TARGET_OS"

echo "Staged resources in $RES_DIR:"
du -sh "$RES_DIR/frontend" "$RES_DIR/backend" "$RES_DIR/gateway" "$RES_DIR/cli"
