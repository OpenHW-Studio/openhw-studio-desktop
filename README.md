# OpenHW Studio Desktop

Installable desktop wrapper (Electron) bundling:
- **OpenHW Studio Frontend** (`OpenHW-studio-frontend/dist`) served with COOP/COEP headers for WASM `SharedArrayBuffer` workers
- **OpenHW Studio Backend** (`openhw-studio-backend`) running on Electron's bundled Node runtime (`ELECTRON_RUN_AS_NODE=1`) with writable `DATA_ROOT` in `userData`
- **Unified Gateway** (`openhw-gw` + `os_ble_bridge.py` + `virtual_ble_cli.py`) on `127.0.0.1:5030`
- **arduino-cli** (pinned, `resources/cli/`, staged by `scripts/stage-cli.sh`) so local compiles work without a host install

## Connection & compiler model

Two independent choices (Settings window, `Ctrl+,`):

- **Connection — Online (default) / Offline.**
  Online: everything except compiles talks to the real OpenHW server
  (`https://openhw-studio.fossee.in` by default) — login, community,
  classroom, cloud projects. The desktop is a client of the hosted
  backend; no local backend process runs for these routes.
  Offline: the bundled local backend serves everything (simulator,
  bundled examples, local compiles). Login/community/classroom are
  unavailable offline — that is the explicit trade-off of opting out
  of the server.
- **Compiler — Remote / Host / Built-in / Browser**, independent of
  connection:
  - *Remote*: hosted compiler worker via the real backend.
  - *Host*: the machine's own `arduino-cli` (auto-detected or custom
    path), using its existing cores in `~/.arduino15`.
  - *Built-in*: app-managed arduino-cli — the binary shipped in
    `resources/cli` (or a pinned download into `userData/bin`), with
    cores/config under an app-owned `userData/cli-home`. Never touches
    the user's `~/.arduino15`.
  - *Browser*: in-app WASM compiler first, backend as fallback.
  - *Compiler fallback* (default on): if the selected compiler is
    unreachable, compile/library requests are retried against another
    available source (remote ↔ local CLI). Non-compiler routes never
    fall back.

Settings (`connectionMode`, `compilerMode`, `compilerFallback`,
`remoteUrl`, `hostArduinoCliPath`, `gatewayPort`) live in
`userData/settings.json`; older `backendMode: local|remote|hybrid`
files migrate automatically (local → offline, otherwise online).

### Board cores are installed, not shipped

AVR + RP2040 + ESP32 + STM32 toolchains are several GB and per-OS, so
they are **not** baked into the installer. Settings → *Arduino CLI &
Board Cores* → **Install Compiler Pack** downloads all four cores
once (ESP32 pinned, mirroring `Dockerfile.compiler`) into the active
CLI's data directory, with live progress. Per-core Install/Update and
*Update All Cores* buttons manage them afterwards; the same section
shows the version of every CLI source (host / built-in / shipped) and
which one is active.

## Settings sections

1. **Connection & Compiler** — online/offline, server URL, compiler source, fallback, host CLI path.
2. **Arduino CLI & Board Cores** — version of each CLI source, active CLI, core install/update.
3. **Library Management** — search/install/uninstall libraries for the active CLI.
4. **Unified Gateway** — local gateway port + status/start/stop/panel. Always local, every mode.
5. **Backup & Data** — export/import `settings.json`, full app-data
   backup (`.tar.gz`, includes downloaded CLI + cores), reset to
   defaults. Restore a full backup by quitting the app, extracting
   over the app-data folder, and relaunching.

## Local Build

```bash
npm install
bash scripts/stage-assets.sh   # frontend build + backend + gateway (Go) + pinned arduino-cli
npm run dist:linux    # builds .rpm and .AppImage into dist/
```

`bash scripts/stage-cli.sh [os] [arch]` stages *only* the pinned
arduino-cli binary (override version with `ARDUINO_CLI_VERSION`, keep
in sync with `ARDUINO_CLI_VERSION` in `settings.js`).

### In-browser compiler assets are bundled, not downloaded

The frontend is built with `VITE_COMPILE_ASSET_BASE=/compile-assets`
and `scripts/stage-wasm-assets.sh` stages the full published
in-browser-compiler tree (pinned clang toolchain, board packs,
library packs, manifests — ~1 GB) into `compile-assets/` inside the
installer, so Browser-mode compiles work fully offline. Native board
cores for the Host/Built-in compiler stay opt-in downloads (the
Compiler Pack above). Skip with `SKIP_WASM_ASSETS=1`; source checkout
via `WASM_COMPILER_DIR` (default `~/Pictures/wasm-compiler`), library
packs via `WASM_INCLUDE_LIBRARIES=0`.

## Supported Installers (via GitHub Actions `release.yml`)
- **Windows:** `.exe` (NSIS)
- **Linux:** `.rpm`, `.deb`, `.AppImage`
- **macOS:** `.dmg`

Releases are managed by the workflow's manual-run form
(*Build & Release Desktop App → Run workflow*):

- **branch** — branch to build from (default `main`). The workflow
  resolves its commit SHA once and builds every installer, and later
  tags, that exact commit.
- **release_tag** — version/tag to create (e.g. `v1.0.1`, must not
  already exist). Leave empty for an artifacts-only build.
- **release_description** — text shown at the top of the GitHub
  Release notes (auto-generated notes are appended below it).
- **prerelease** — optionally mark the Release as a pre-release.

Flow: validate version → build installers → create + push the
annotated tag → publish the GitHub Release with all installers.
Pushing a `v*` tag yourself still works (same build + publish, tag
already exists). Manual runs without a version build artifacts only
(no tag, no Release entry).
