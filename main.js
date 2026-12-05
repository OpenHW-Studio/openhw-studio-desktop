const { app, BrowserWindow, Menu, ipcMain, session, shell } = require('electron');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');

const {
  loadSettings,
  saveSettings,
  getBuiltinCliPath,
  detectHostArduinoCli,
  resolveActiveArduinoCli,
  installBuiltinArduinoCli,
  runCliJson,
  runCliText,
} = require('./settings');

let mainWindow = null;
let settingsWindow = null;
let gatewayWindow = null;
let backendProc = null;
let gatewayProc = null;
let uiServer = null;
let currentSettings = null;
let activeBackendPort = 5000;
let activeUiPort = 4173;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.bin': 'application/octet-stream',
  '.hex': 'text/plain; charset=utf-8',
  '.uf2': 'application/octet-stream',
};

function getResourcesRoot() {
  if (app.isPackaged) {
    return process.resourcesPath;
  }
  return path.join(__dirname, 'resources');
}

function getFreePort(preferred) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => {
      const srv2 = net.createServer();
      srv2.unref();
      srv2.listen(0, '127.0.0.1', () => {
        const port = srv2.address().port;
        srv2.close(() => resolve(port));
      });
    });
    srv.listen(preferred, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function stopGateway() {
  if (gatewayProc) {
    try { gatewayProc.kill('SIGTERM'); } catch {}
    gatewayProc = null;
  }
}

function startGateway(resourcesRoot, port) {
  if (gatewayProc) return;
  const gwDir = path.join(resourcesRoot, 'gateway');
  const binName = process.platform === 'win32' ? 'openhw-gw.exe' : 'openhw-gw';
  const gwBin = path.join(gwDir, binName);
  if (!fs.existsSync(gwBin)) {
    console.warn('[Desktop] Gateway binary not found at:', gwBin);
    return;
  }
  gatewayProc = spawn(gwBin, [], {
    cwd: gwDir,
    env: {
      ...process.env,
      GATEWAY_PORT: String(port || 5030),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  gatewayProc.stdout.on('data', (d) => process.stdout.write(`[Gateway] ${d}`));
  gatewayProc.stderr.on('data', (d) => process.stderr.write(`[Gateway] ${d}`));
  gatewayProc.on('exit', (code) => {
    console.log(`[Desktop] Gateway exited with code ${code}`);
    gatewayProc = null;
  });
}

function stopBackend() {
  if (backendProc) {
    try { backendProc.kill('SIGTERM'); } catch {}
    backendProc = null;
  }
}

function needsLocalBackend(settings) {
  if (!settings) return false;
  if (settings.backendMode === 'local') return true;
  return settings.compilerMode === 'host' || settings.compilerMode === 'builtin';
}

function startBackend(resourcesRoot, backendPort) {
  stopBackend();
  if (!needsLocalBackend(currentSettings)) {
    console.log('[Desktop] Remote mode active — skipping local backend process.');
    return;
  }
  const backendDir = path.join(resourcesRoot, 'backend');
  const entry = path.join(backendDir, 'src', 'server.js');
  if (!fs.existsSync(entry)) {
    console.warn('[Desktop] Backend entry not found at:', entry);
    return;
  }

  const userData = app.getPath('userData');
  const dataRoot = path.join(userData, 'data');
  fs.mkdirSync(dataRoot, { recursive: true });

  const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  const examplesDir = path.join(backendDir, 'openhw-studio-examples', 'examples');
  const activeCli = resolveActiveArduinoCli(userData, currentSettings);
  const role = currentSettings.backendMode === 'local' ? '' : 'compiler';

  backendProc = spawn(process.execPath, [entry], {
    cwd: backendDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(backendPort),
      ROLE: role,
      DATA_ROOT: dataRoot,
      EXAMPLES_DIR: fs.existsSync(examplesDir) ? examplesDir : '',
      ARDUINO_CLI_PATH: activeCli || 'arduino-cli',
      SESSION_SECRET: sessionSecret,
      NODE_ENV: 'production',
      FRONTEND_URL: 'http://127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  backendProc.stdout.on('data', (d) => process.stdout.write(`[Backend] ${d}`));
  backendProc.stderr.on('data', (d) => process.stderr.write(`[Backend] ${d}`));
  backendProc.on('exit', (code) => {
    console.log(`[Desktop] Backend exited with code ${code}`);
    backendProc = null;
  });
}

function shouldUseRemote(reqUrl) {
  const s = currentSettings;
  const isCompileOrLib = reqUrl.startsWith('/api/compile') || reqUrl.startsWith('/api/lib-');
  if (isCompileOrLib && s.compilerMode === 'remote') return true;
  if (isCompileOrLib && (s.compilerMode === 'host' || s.compilerMode === 'builtin')) return false;
  if (s.backendMode === 'remote' || s.backendMode === 'hybrid') return true;
  return false;
}

function proxyRequest(req, res, backendPort) {
  const reqUrl = req.url || '/';
  const useRemote = shouldUseRemote(reqUrl);

  if (useRemote) {
    let target;
    try {
      target = new URL(currentSettings.remoteUrl || 'https://openhw-studio.fossee.in');
    } catch {
      target = new URL('https://openhw-studio.fossee.in');
    }
    const lib = target.protocol === 'https:' ? https : http;
    const basePath = target.pathname.replace(/\/+$/, '');
    const headers = { ...req.headers, host: target.host };
    delete headers['origin'];

    const proxyReq = lib.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${basePath}${reqUrl}`,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, {
          ...proxyRes.headers,
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
        });
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Remote backend unreachable', details: err.message }));
    });
    req.pipe(proxyReq);
    return;
  }

  const localPath = (currentSettings.backendMode !== 'local' && reqUrl.startsWith('/api/lib-'))
    ? reqUrl.replace(/^\/api\/lib-/, '/api/compile/lib-')
    : reqUrl;

  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: backendPort,
      path: localPath,
      method: req.method,
      headers: req.headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, {
        ...proxyRes.headers,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      });
      proxyRes.pipe(res);
    }
  );
  proxyReq.on('error', (err) => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Local backend unavailable', details: err.message }));
  });
  req.pipe(proxyReq);
}

function startStaticAndProxyServer(resourcesRoot, uiPort, backendPort) {
  const distDir = path.join(resourcesRoot, 'frontend');
  const indexHtml = path.join(distDir, 'index.html');

  return new Promise((resolve) => {
    uiServer = http.createServer((req, res) => {
      const reqUrl = req.url || '/';

      if (reqUrl.startsWith('/api') || reqUrl.startsWith('/auth')) {
        return proxyRequest(req, res, backendPort);
      }

      const cleanPath = decodeURIComponent(reqUrl.split('?')[0]);
      const relPath = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
      let targetFile = path.resolve(distDir, relPath);
      if (!targetFile.startsWith(path.resolve(distDir)) || !fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
        targetFile = indexHtml;
      }

      const ext = path.extname(targetFile).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      });
      fs.createReadStream(targetFile).pipe(res);
    });

    uiServer.listen(uiPort, '127.0.0.1', () => {
      console.log(`[Desktop] UI server listening on http://127.0.0.1:${uiPort}`);
      resolve();
    });
  });
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 920,
    height: 760,
    title: 'OpenHW Studio — Settings',
    parent: mainWindow || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  settingsWindow.setMenuBarVisibility(false);
  settingsWindow.loadFile(path.join(__dirname, 'settings.html'));
  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}

function openGatewayWindow() {
  if (gatewayWindow && !gatewayWindow.isDestroyed()) {
    gatewayWindow.focus();
    return;
  }
  gatewayWindow = new BrowserWindow({
    width: 1100,
    height: 780,
    title: 'OpenHW Studio — Unified Gateway',
    parent: mainWindow || undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  gatewayWindow.setMenuBarVisibility(false);
  gatewayWindow.loadFile(path.join(__dirname, 'gateway.html'));
  gatewayWindow.on('closed', () => {
    gatewayWindow = null;
  });
}

function buildAppMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'Settings...', accelerator: 'CmdOrCtrl+,', click: openSettingsWindow },
        { label: 'Gateway Panel...', accelerator: 'CmdOrCtrl+G', click: openGatewayWindow },
        {
          label: 'Open Gateway in Browser',
          click: () => shell.openExternal(`http://127.0.0.1:${currentSettings.gatewayPort || 5030}/`),
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpc() {
  const userData = app.getPath('userData');
  const getCli = () => {
    const active = resolveActiveArduinoCli(userData, currentSettings);
    if (active) return active;
    const builtin = getBuiltinCliPath(userData);
    if (fs.existsSync(builtin)) return builtin;
    const host = detectHostArduinoCli(currentSettings.hostArduinoCliPath);
    return host.found ? host.path : '';
  };

  ipcMain.handle('desktop:get-settings', () => currentSettings);
  ipcMain.handle('desktop:save-settings', (_ev, next) => {
    currentSettings = saveSettings(userData, next);
    startBackend(getResourcesRoot(), activeBackendPort);
    return currentSettings;
  });
  ipcMain.handle('desktop:probe-cli', (_ev, customPath) => {
    const host = detectHostArduinoCli(customPath);
    const builtinPath = getBuiltinCliPath(userData);
    let builtin = { found: false, path: builtinPath, version: '' };
    if (fs.existsSync(builtinPath)) {
      try {
        builtin = {
          found: true,
          path: builtinPath,
          version: execFileSync(builtinPath, ['version'], { encoding: 'utf8', timeout: 3000 }).trim(),
        };
      } catch {
        builtin = { found: true, path: builtinPath, version: 'installed' };
      }
    }
    return { host, builtin };
  });
  ipcMain.handle('desktop:install-builtin-cli', () => installBuiltinArduinoCli(userData));
  ipcMain.handle('desktop:install-core', async (_ev, coreId) => {
    const cli = getCli();
    await runCliText(cli, ['config', 'init', '--overwrite']).catch(() => {});
    await runCliText(cli, [
      'config', 'set', 'board_manager.additional_urls',
      'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json',
      'https://espressif.github.io/arduino-esp32/package_esp32_index.json',
      'https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json',
    ]);
    await runCliText(cli, ['core', 'update-index']);
    return runCliText(cli, ['core', 'install', coreId]);
  });
  ipcMain.handle('desktop:list-libs', () => runCliJson(getCli(), ['lib', 'list']));
  ipcMain.handle('desktop:search-libs', (_ev, query) => runCliJson(getCli(), ['lib', 'search', String(query || '')]));
  ipcMain.handle('desktop:install-lib', (_ev, name) => runCliText(getCli(), ['lib', 'install', String(name || '')]));
  ipcMain.handle('desktop:uninstall-lib', (_ev, name) => runCliText(getCli(), ['lib', 'uninstall', String(name || '')]));
  ipcMain.handle('desktop:open-data-folder', () => shell.openPath(userData));
  ipcMain.handle('desktop:open-gateway-gui', () => shell.openExternal(`http://127.0.0.1:${currentSettings.gatewayPort || 5030}/`));
  ipcMain.handle('desktop:gateway-status', () => new Promise((resolve) => {
    const port = currentSettings.gatewayPort || 5030;
    const req = http.get(`http://127.0.0.1:${port}/api/status`, { timeout: 600 }, (res) => {
      res.resume();
      resolve({ running: res.statusCode === 200, port });
    });
    req.on('error', () => resolve({ running: Boolean(gatewayProc), port }));
    req.on('timeout', () => { req.destroy(); resolve({ running: Boolean(gatewayProc), port }); });
  }));
  ipcMain.handle('desktop:gateway-start', () => {
    startGateway(getResourcesRoot(), currentSettings.gatewayPort || 5030);
    return { ok: true };
  });
  ipcMain.handle('desktop:gateway-stop', () => {
    stopGateway();
    return { ok: true };
  });
}

function stopChildren() {
  if (gatewayProc) {
    try { gatewayProc.kill('SIGTERM'); } catch {}
    gatewayProc = null;
  }
  stopBackend();
  if (uiServer) {
    try { uiServer.close(); } catch {}
    uiServer = null;
  }
}

async function createWindow() {
  const userData = app.getPath('userData');
  currentSettings = loadSettings(userData);
  registerIpc();
  buildAppMenu();

  const resourcesRoot = getResourcesRoot();
  activeUiPort = await getFreePort(4173);
  activeBackendPort = await getFreePort(5000);

  startGateway(resourcesRoot, currentSettings.gatewayPort || 5030);
  startBackend(resourcesRoot, activeBackendPort);
  await startStaticAndProxyServer(resourcesRoot, activeUiPort, activeBackendPort);

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...(details.responseHeaders || {}) };
    if (details.url.startsWith(`http://127.0.0.1:${activeUiPort}`)) {
      headers['Cross-Origin-Opener-Policy'] = ['same-origin'];
      headers['Cross-Origin-Embedder-Policy'] = ['require-corp'];
    }
    callback({ responseHeaders: headers });
  });

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    title: 'OpenHW Studio',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  await mainWindow.loadURL(`http://127.0.0.1:${activeUiPort}/simulator`);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(createWindow);
app.on('before-quit', stopChildren);
app.on('window-all-closed', () => {
  stopChildren();
  app.quit();
});
