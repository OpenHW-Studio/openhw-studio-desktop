#!/usr/bin/env bash
# Download the PINNED arduino-cli binary into resources/cli/ so the
# installer ships a ready-to-run CLI (cores are installed on demand by
# the app's "Compiler Pack" — they are several GB and per-OS, so they
# never go in the installer).
#
# Usage: stage-cli.sh [target-os] [target-arch]
#   target-os:   linux | darwin | macos | windows | win32 (default: host OS)
#   target-arch: x86_64 | amd64 | arm64 | aarch64        (default: host arch)
# Env overrides:
#   ARDUINO_CLI_VERSION  release version (default: 1.5.1 — keep in sync
#                        with ARDUINO_CLI_VERSION in settings.js)
#   ARDUINO_CLI_URL      full download URL (bypasses version/os/arch mapping)
#   OUT_DIR              destination dir (default: <repo>/resources/cli)
set -euo pipefail

VERSION="${ARDUINO_CLI_VERSION:-1.5.1}"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/resources/cli}"

TARGET_OS="${1:-$(uname -s | tr '[:upper:]' '[:lower:]')}"
TARGET_ARCH="${2:-$(uname -m)}"

case "$TARGET_OS" in
  linux)          OS_PART="Linux" ;;
  darwin|macos)   OS_PART="macOS" ;;
  windows|win32)  OS_PART="Windows" ;;
  *) echo "stage-cli: unsupported target OS '$TARGET_OS'" >&2; exit 1 ;;
esac

case "$TARGET_ARCH" in
  x86_64|amd64)   ARCH_PART="64bit" ;;
  arm64|aarch64)  ARCH_PART="ARM64" ;;
  *) echo "stage-cli: unsupported target arch '$TARGET_ARCH'" >&2; exit 1 ;;
esac

if [ "$OS_PART" = "Windows" ]; then EXT="zip"; BIN="arduino-cli.exe"; else EXT="tar.gz"; BIN="arduino-cli"; fi
URL="${ARDUINO_CLI_URL:-https://downloads.arduino.cc/arduino-cli/arduino-cli_${VERSION}_${OS_PART}_${ARCH_PART}.${EXT}}"

mkdir -p "$OUT_DIR"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "=== arduino-cli ${VERSION} (${OS_PART}_${ARCH_PART}) -> ${OUT_DIR}/${BIN} ==="
echo "    ${URL}"
curl -fsSL -o "$TMP_DIR/pkg.${EXT}" "$URL"

if [ "$EXT" = "tar.gz" ]; then
  tar -xzf "$TMP_DIR/pkg.${EXT}" -C "$TMP_DIR" arduino-cli
else
  python3 -m zipfile -e "$TMP_DIR/pkg.${EXT}" "$TMP_DIR" 2>/dev/null \
    || unzip -q "$TMP_DIR/pkg.${EXT}" -d "$TMP_DIR"
fi

mv "$TMP_DIR/$BIN" "$OUT_DIR/$BIN"
chmod +x "$OUT_DIR/$BIN" || true

echo "Staged: $("$OUT_DIR/$BIN" version 2>/dev/null || echo "binary present (cannot run host-arch check)")"
du -sh "$OUT_DIR/$BIN"
