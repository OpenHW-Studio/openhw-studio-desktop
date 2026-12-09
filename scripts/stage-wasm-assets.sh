#!/usr/bin/env bash
# Stage the in-browser compiler's static WASM assets into the packaged
# frontend at compile-assets/, so the desktop app works fully offline
# (in browser-compiler mode) instead of downloading the toolchain,
# board packs and library packs from the GitHub Pages mirror at runtime.
#
# This replicates the assembly in danish9661/arduino-compiler-wasm
# .github/workflows/pages.yml (the published static site): web/, data/,
# dist/ packs, eval/pack100, esp32 overlays, gcc-fallback, pruned core
# packs, library-store packs, the pages-unpublished policy, the
# .tar.br -> .tar.gz transcode, and the pinned clang toolchain fetch +
# hash verification. Keep in sync with that workflow when it changes.
#
# The staged tree is the *published* (remote) layout. Because the
# frontend is built with VITE_COMPILE_ASSET_BASE=/compile-assets, it
# requests the dev-style paths (manifests/*.json); a manifests/ alias
# layer is therefore generated on top of the published files. Every
# other requested path (toolchain/, packs/, gcc-fallback/, ...) is
# identical between the two layouts.
#
# Usage: stage-wasm-assets.sh [wasm-compiler-src]
# Env:
#   WASM_COMPILER_DIR   source repo (default: $HOME/Pictures/wasm-compiler)
#   WASM_OUT_DIR        destination (default: <repo>/resources/frontend/compile-assets)
#   WASM_REQUIRED=1     fail instead of warn+skip when no source is found
#   WASM_SKIP_TOOLCHAIN=1  skip the pinned clang toolchain fetch (tests)
#   WASM_INCLUDE_LIBRARIES=0  exclude library packs (library-store, dist
#                       libs). Browser compiles needing those libraries
#                       then fall back to the backend compiler. Default: include.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${1:-${WASM_COMPILER_DIR:-}}"
if [ -z "$SRC" ] && [ -d "$HOME/Pictures/wasm-compiler" ]; then
  SRC="$HOME/Pictures/wasm-compiler"
fi
OUT="${WASM_OUT_DIR:-$ROOT_DIR/resources/frontend/compile-assets}"

if [ -z "$SRC" ] || [ ! -d "$SRC/web" ]; then
  if [ "${WASM_REQUIRED:-0}" = "1" ]; then
    echo "stage-wasm-assets: wasm-compiler source not found (looked at: ${SRC:-<unset>}, \$HOME/Pictures/wasm-compiler)" >&2
    echo "Set WASM_COMPILER_DIR to a checkout of danish9661/arduino-compiler-wasm." >&2
    exit 1
  fi
  echo "stage-wasm-assets: no wasm-compiler source found — skipping (browser compiler will use the remote mirror / backend fallback)."
  echo "  Set WASM_COMPILER_DIR or SKIP_WASM_ASSETS=1 to silence."
  exit 0
fi

echo "=== Staging in-browser compiler WASM assets ==="
echo "    src: $SRC"
echo "    out: $OUT"

rm -rf "$OUT"
mkdir -p "$OUT/data" "$OUT/libraries" "$OUT/packs/main" "$OUT/packs/esp32" \
         "$OUT/toolchain/clang-v3" "$OUT/gcc-fallback" "$OUT/src" "$OUT/manifests/libraries"

# web/ UI + routes (board-runtime.json, board-options.json, esp32-fs.json,
# stm32-sysroot.tar.br, assets/esp32/...) at the site root.
cp -R "$SRC/web/." "$OUT/"
# Engine modules the browser imports.
if [ -d "$SRC/src/engine" ]; then
  cp -R "$SRC/src/engine" "$OUT/src/"
fi

# Registry + engine data.
cp "$SRC/data/fqbns.json" "$OUT/fqbns.json"
cp -R "$SRC/data/fqbns" "$OUT/data/"
cp "$SRC/data/core-libraries.json" "$OUT/data/"
cp "$SRC/libraries/index.json" "$OUT/libraries/"

# Main pack tree (board packs, family layers, libs).
mkdir -p "$OUT/packs/main/dist"
cp -R "$SRC/dist/." "$OUT/packs/main/dist/"
# Eval GCC library packs referenced by manifest rows.
if [ -d "$SRC/eval/pack100" ]; then
  mkdir -p "$OUT/packs/main/eval"
  cp -R "$SRC/eval/pack100" "$OUT/packs/main/eval/"
fi
cp -R "$SRC/web/assets/esp32/." "$OUT/packs/esp32/"

# Scratch/alternate trees the published site drops (never fetched by a
# browser route; see upstream pages.yml for the rationale).
rm -rf "$OUT/packs/main/dist/.avr-pack-work" \
       "$OUT/packs/main/dist/.golden-ref" \
       "$OUT/packs/main/dist/packs/pruned" \
       "$OUT/packs/main/dist/packs/.work" \
       "$OUT/packs/main/dist/packs/cores/esp32/3.3.10/esp32-esp32-esp32/5f781b8360a3" \
       "$OUT/packs/main/dist/packs/cores/esp32/3.3.10/esp32-esp32-esp32c3/5f781b8360a3" \
       "$OUT/packs/main/dist/packs/cores/stm32/2.12.0/STMicroelectronics-stm32-Nucleo_144-pnum=NUCLEO_F429ZI/815cf0e8cd58" \
       "$OUT/packs/main/dist/packs/cores/stm32/2.12.0/STMicroelectronics-stm32-Nucleo_64-pnum=NUCLEO_F401RE/76f1d1c5f585" \
       "$OUT/packs/main/dist/gcc-fallback" \
       "$OUT/packs/main/dist/packs/libs/esp32/esp32-esp32-esp32/U8g2/2.36.19/cb661e7bf54c" \
       "$OUT/packs/main/dist/packs/libs/esp32/esp32-esp32-esp32s3/U8g2/2.36.19/cb661e7bf54c" \
       "$OUT/packs/main/dist/packs/libs/esp32/esp32-esp32-esp32c3/U8g2/2.36.19/cb661e7bf54c" \
       "$OUT/packs/main/dist/packs/libs/esp32/esp32-esp32-esp32c6/U8g2/2.36.19/cb661e7bf54c"

export WASM_SRC="$SRC" WASM_OUT="$OUT"

# Pruned core packs + library-store packs, published once under
# packs/core/<key>/ and packs/lib/<key>/ (source .tar.br; transcoded below).
# GCC-fallback catalog/packs and ESP32 FS evidence bins.
node --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const SRC = process.env.WASM_SRC;
const OUT = process.env.WASM_OUT;
const copy = (src, dest) => {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
};

const runtime = JSON.parse(fs.readFileSync(path.join(SRC, 'web/board-runtime.json'), 'utf8'));
for (const b of runtime.boards ?? []) {
  for (const p of b.packs ?? []) {
    if (p.kind === 'pruned' && p.path) {
      copy(path.join(SRC, p.path), path.join(OUT, 'packs/core', p.key, 'pack.tar.br'));
    }
  }
}
const store = path.join(SRC, 'dist/library-store');
if (fs.existsSync(store)) {
  for (const key of fs.readdirSync(store)) {
    const src = path.join(store, key, 'pack.tar.br');
    if (!fs.existsSync(src)) continue;
    copy(src, path.join(OUT, 'packs/lib', key, 'pack.tar.br'));
  }
}
const catalog = JSON.parse(fs.readFileSync(path.join(SRC, 'dist/gcc-fallback/catalog.json'), 'utf8'));
copy(path.join(SRC, 'dist/gcc-fallback/catalog.json'), path.join(OUT, 'gcc-fallback/catalog.json'));
for (const [key, entry] of Object.entries(catalog.entries ?? {})) {
  copy(path.join(SRC, entry.packPath), path.join(OUT, `gcc-fallback/pack/${key}/pack.tar.br`));
}
const fsSpec = JSON.parse(fs.readFileSync(path.join(SRC, 'web/esp32-fs.json'), 'utf8'));
for (const entry of fsSpec.entries ?? []) {
  copy(path.join(SRC, 'web', entry.image.file), path.join(OUT, `esp32-fs/image/${entry.scheme}.bin`));
  copy(path.join(SRC, 'web', entry.partitionTable.file), path.join(OUT, `esp32-fs/partition-table/${entry.scheme}.bin`));
}
console.log('pruned core + library-store + gcc-fallback + esp32-fs staged');
NODE
find "$OUT/packs/main/dist/library-store" -name '*.tar.br' -delete 2>/dev/null || true

# Pages size policy: drop the named full core packs, publish availability.
if [ -f "$SRC/web/pages-unpublished.json" ]; then
  node --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const SRC = process.env.WASM_SRC;
const OUT = process.env.WASM_OUT;
const policy = JSON.parse(fs.readFileSync(path.join(SRC, 'web/pages-unpublished.json'), 'utf8'));
const runtime = JSON.parse(fs.readFileSync(path.join(SRC, 'web/board-runtime.json'), 'utf8'));
const byKey = new Map();
for (const b of runtime.boards ?? []) for (const p of b.packs ?? []) byKey.set(p.key, p);
const unpublished = [];
for (const key of policy.keys ?? []) {
  const p = byKey.get(key);
  if (!p) throw new Error(`pages-unpublished: ${key} is not in board-runtime.json`);
  if (p.kind === 'pruned') throw new Error(`pages-unpublished: refusing to drop pruned pack ${key}`);
  if (p.path.includes('packs/family/')) throw new Error(`pages-unpublished: refusing to drop family layer ${key}`);
  const dest = path.join(OUT, 'packs/main', p.path);
  if (!fs.existsSync(dest)) throw new Error(`pages-unpublished: expected ${dest}`);
  fs.rmSync(dest);
  unpublished.push({ key: p.key, fqbn: p.fqbn, bytes: p.bytes, sha256: p.sha256, reason: policy.reason });
}
fs.writeFileSync(path.join(OUT, 'pack-availability.json'), JSON.stringify({
  schema: 1,
  generatedAt: new Date().toISOString(),
  source: 'web/pages-unpublished.json',
  reason: policy.reason,
  unpublished,
}, null, 2) + '\n');
console.log(`pack-availability: ${unpublished.length} full core pack(s) not published`);
NODE
fi

# Optional: drop library packs entirely (smaller installer; affected
# browser compiles fall back to the backend compiler).
if [ "${WASM_INCLUDE_LIBRARIES:-1}" = "0" ]; then
  echo "WASM_INCLUDE_LIBRARIES=0 — excluding library packs"
  rm -rf "$OUT/packs/lib" \
         "$OUT/packs/main/dist/library-store" \
         "$OUT/packs/main/dist/packs/libs" \
         "$OUT/packs/main/dist/stm32-libs" \
         "$OUT/packs/main/dist/named-fixes"
fi

# Serve packs as gzip (identical transcode to the published site:
# brotli-decompress, verify USTAR, gzip level 6, replace .tar.br).
node --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
const OUT = process.env.WASM_OUT;
let n = 0;
const walk = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith('.tar.br')) {
      const raw = fs.readFileSync(p);
      const tar = zlib.brotliDecompressSync(raw);
      if (new TextDecoder('latin1').decode(tar.subarray(257, 262)) !== 'ustar') {
        throw new Error(`${p}: not a USTAR after brotli decode`);
      }
      fs.writeFileSync(p.replace(/\.tar\.br$/, '.tar.gz'), zlib.gzipSync(tar, { level: 6 }));
      fs.unlinkSync(p);
      n++;
    }
  }
};
walk(OUT);
console.log(`transcoded ${n} pack assets to raw gzip`);
NODE

# Pinned clang toolchain (fetch + hash/size verification + licenses).
if [ "${WASM_SKIP_TOOLCHAIN:-0}" != "1" ]; then
  node --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const SRC = process.env.WASM_SRC;
const OUT = process.env.WASM_OUT;
const spec = JSON.parse(fs.readFileSync(path.join(SRC, 'toolchain/reference-cache.json'), 'utf8'));
const dir = path.join(OUT, 'toolchain/clang-v3');
fs.mkdirSync(dir, { recursive: true });
for (const f of spec.files) {
  const dest = path.join(dir, f.name);
  const bootstrap = spec.bootstrapDir ? path.join(spec.bootstrapDir, f.name) : '';
  if (bootstrap && fs.existsSync(bootstrap)) {
    fs.copyFileSync(bootstrap, dest);
    console.log(`bootstrap ${f.name}`);
  } else {
    const url = `${String(spec.urlBase).replace(/\/+$/, '')}/${f.name}`;
    console.log(`fetching ${f.name}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`fetch ${url} failed: HTTP ${res.status}`);
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  }
  const buf = fs.readFileSync(dest);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== f.sha256 || buf.length !== f.bytes) {
    throw new Error(`toolchain ${f.name}: hash/size mismatch (${sha}, ${buf.length})`);
  }
}
for (const lic of ['LICENSE-LLVM.txt', 'LICENSE-MIT-clang-headers.txt', 'LICENSE-wasi-libc.txt', 'ATTRIBUTION-clang-wasm.md']) {
  const src = path.join(SRC, 'toolchain', lic);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, lic));
}
if (fs.existsSync(path.join(dir, 'bundle.json'))) {
  throw new Error('bundle.json must not be published');
}
console.log(`toolchain: ${spec.files.length} pinned files verified`);
NODE
fi

# manifests/ alias layer: the frontend (built with
# VITE_COMPILE_ASSET_BASE=/compile-assets) asks for dev-style manifest
# paths; the published tree names the same bytes differently.
cp "$OUT/fqbns.json" "$OUT/manifests/fqbns.json"
cp "$OUT/board-runtime.json" "$OUT/manifests/board-runtime.json"
cp "$OUT/board-options.json" "$OUT/manifests/board-options.json"
cp "$OUT/data/core-libraries.json" "$OUT/manifests/core-libraries.json"
cp "$OUT/libraries/index.json" "$OUT/manifests/libraries-index.json"
cp "$OUT/esp32-fs.json" "$OUT/manifests/esp32-fs.json"
for libjson in "$OUT"/data/fqbns/*/libraries.json; do
  [ -f "$libjson" ] || continue
  slug="$(basename "$(dirname "$libjson")")"
  cp "$libjson" "$OUT/manifests/libraries/$slug.json"
done

# Sanity: the files the in-browser compiler fetches first must exist.
for required in manifests/fqbns.json manifests/board-runtime.json fqbns.json board-runtime.json; do
  if [ ! -f "$OUT/$required" ]; then
    echo "stage-wasm-assets: required file missing after staging: $required" >&2
    exit 1
  fi
done
if [ "${WASM_SKIP_TOOLCHAIN:-0}" != "1" ] && [ ! -f "$OUT/toolchain/clang-v3/clang.wasm" ]; then
  echo "stage-wasm-assets: toolchain/clang-v3/clang.wasm missing after staging" >&2
  exit 1
fi

echo "Staged WASM assets in $OUT:"
du -sh "$OUT"
