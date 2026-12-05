# OpenHW Studio Desktop

Installable desktop wrapper (Electron) bundling:
- **OpenHW Studio Frontend** (`OpenHW-studio-frontend/dist`) served with COOP/COEP headers for WASM `SharedArrayBuffer` workers
- **OpenHW Studio Backend** (`openhw-studio-backend`) running on Electron's bundled Node runtime (`ELECTRON_RUN_AS_NODE=1`) with writable `DATA_ROOT` in `userData`
- **Unified Gateway** (`openhw-gw` + `os_ble_bridge.py` + `virtual_ble_cli.py`) on `127.0.0.1:5030`

## Local Build

```bash
npm install
bash scripts/stage-assets.sh
npm run dist:linux    # builds .rpm and .AppImage into dist/
```

## Supported Installers (via GitHub Actions `release.yml`)
- **Windows:** `.exe` (NSIS)
- **Linux:** `.rpm`, `.deb`, `.AppImage`
- **macOS:** `.dmg`

