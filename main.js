const { app, BrowserWindow, Menu, dialog, ipcMain, session, shell } = require('electron');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');

const {
  DEFAULT_SETTINGS,
  COMPILER_PACK_CORES,
  loadSettings,
  saveSettings,
  getBuiltinCliPath,
  getBundledCliPath,
  detectHostArduinoCli,
  cliContextFor,
  anyCliContext,
  cliArgsWithContext,
  cliEnvWithContext,
  installBuiltinArduinoCli,
  installCompilerPack,
  ensureCliConfig,
  cliVersion,
  runCliJson,
  runCliText,
  isCompileRoute,
  shouldUseRemote,
  needsLocalBackend,
  localBackendRole,
} = require('./settings');

let mainWindow = null;
let settingsWindow = null;
let gatewayWindow = null;
let backendProc = null;
let gatewayProc = null;
let uiServer = null;
let currentSettings = null;
let currentCliContext = null;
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

let activeGatewayPort = null;

function gatewayUiPort() {
  return activeGatewayPort || (currentSettings && currentSettings.gatewayPort) || 5030;
}

function stopGateway() {
  if (gatewayProc) {
    try { gatewayProc.kill('SIGTERM'); } catch {}
    gatewayProc = null;
  }
  activeGatewayPort = null;
}

// Async so callers (Start button) learn the outcome. The gateway binary
// falls back to a free port when the configured one is busy and prints
// e.g. "Dashboard GUI: http://127.0.0.1:5031/" — capture that as the
// effective port instead of blindly assuming the configured port.
async function startGateway(resourcesRoot, port) {
  const configuredPort = port || (currentSettings && currentSettings.gatewayPort) || 5030;
  if (gatewayProc) return { ok: true, alreadyRunning: true, port: gatewayUiPort() };
  try {
    const gwDir = path.join(resourcesRoot, 'gateway');
    const binName = process.platform === 'win32' ? 'openhw-gw.exe' : 'openhw-gw';
    const gwBin = path.join(gwDir, binName);
    if (!fs.existsSync(gwBin)) {
      return { ok: false, error: `Gateway binary not found at: ${gwBin}` };
    }
    const proc = spawn(gwBin, [], {
      cwd: gwDir,
      env: {
        ...process.env,
        GATEWAY_PORT: String(configuredPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    gatewayProc = proc;
    let exited = false;
    let outBuf = '';
    const errTail = [];
    proc.stdout.on('data', (d) => {
      process.stdout.write(`[Gateway] ${d}`);
      outBuf += d.toString();
      const m = outBuf.match(/Dashboard GUI:\s*http:\/\/127\.0\.0\.1:(\d+)\//) || outBuf.match(/fallback port\s+(\d+)/i);
      if (m) activeGatewayPort = parseInt(m[1], 10);
    });
    proc.stderr.on('data', (d) => {
      process.stderr.write(`[Gateway] ${d}`);
      errTail.push(d.toString().trim());
      if (errTail.length > 5) errTail.shift();
    });
    proc.on('exit', (code) => {
      exited = true;
      console.log(`[Desktop] Gateway exited with code ${code}`);
      if (gatewayProc === proc) gatewayProc = null;
      activeGatewayPort = null;
    });
    // Give the binary a moment to bind (or fail) and report its port.
    await new Promise((r) => setTimeout(r, 1200));
    if (exited || gatewayProc !== proc) {
      return { ok: false, error: `Gateway exited immediately${errTail.length ? ': ' + errTail.join(' | ') : ''}` };
    }
    return { ok: true, port: gatewayUiPort(), configuredPort, fallback: activeGatewayPort !== null && activeGatewayPort !== configuredPort };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

// Resolves once the old process is actually gone. Respawning on the
// same port without waiting caused EADDRINUSE crashes on every
// settings save (new backend died, fallback compiler silently gone).
function stopBackend() {
  if (!backendProc) return Promise.resolve();
  const proc = backendProc;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    proc.once('exit', finish);
    try { proc.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      finish();
    }, 2500);
  });
}

// Effective CLI for the local backend: the selected compilerMode's CLI,
// and when fallback is on and that one is missing, any other usable CLI
// (managed/bundled first, then host). Refreshed on every startBackend.
function resolveLocalCliContext() {
  const userData = app.getPath('userData');
  const primary = cliContextFor(userData, currentSettings, getResourcesRoot());
  if (primary.cliPath || !currentSettings.compilerFallback) return primary;
  return anyCliContext(userData, currentSettings, getResourcesRoot());
}

function localCliAvailableNow() {
  return Boolean(currentCliContext && currentCliContext.cliPath);
}

async function startBackend(resourcesRoot, backendPort) {
  await stopBackend();
  currentCliContext = resolveLocalCliContext();
  if (!needsLocalBackend(currentSettings, currentCliContext.cliPath)) {
    console.log('[Desktop] Online + remote compiler — skipping local backend process.');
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
  const activeCli = currentCliContext.cliPath;
  const role = localBackendRole(currentSettings);
  // Managed/bundled CLI lives under an app-owned HOME so its cores/config
  // stay in userData; host CLI inherits the user's real HOME untouched.
  const cliHomeEnv = currentCliContext.homeDir
    ? { HOME: currentCliContext.homeDir, USERPROFILE: currentCliContext.homeDir }
    : {};

  backendProc = spawn(process.execPath, [entry], {
    cwd: backendDir,
    env: {
      ...process.env,
      ...cliHomeEnv,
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

function waitForLocalBackend(port, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const req = http.get(`http://127.0.0.1:${port}/health`, { timeout: 2000 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => (Date.now() > deadline ? resolve(false) : setTimeout(attempt, 300)));
      req.on('timeout', () => {
        req.destroy();
        if (Date.now() > deadline) resolve(false);
        else setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

const MAX_COMPILE_BODY_BYTES = 10 * 1024 * 1024;

function readRequestBody(req, limitBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) { req.destroy(); done(null); return; }
      chunks.push(chunk);
    });
    req.on('end', () => done(Buffer.concat(chunks)));
    req.on('error', () => done(null));
  });
}

// Compiler fallback: compile/lib requests are buffered above, so a
// network-level failure on one side can be retried against the other
// (remote compiler down -> local CLI compiler, and vice versa) when the
// user enabled fallback. Non-compile routes never fall back: online
// auth/community/classroom traffic has no local substitute.
function canFallbackTo(reqUrl, state, target) {
  if (state.fallbackTried) return false;
  if (!isCompileRoute(reqUrl)) return false;
  if (!currentSettings.compilerFallback) return false;
  if (target === 'local') return Boolean(backendProc && localCliAvailableNow());
  if (target === 'remote') return currentSettings.connectionMode === 'online';
  return false;
}

function proxyToRemote(req, res, backendPort, body, state) {
  const reqUrl = req.url || '/';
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
  if (body !== null) headers['content-length'] = String(body.length);

  let responded = false;
  const proxyReq = lib.request(
    {
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${basePath}${reqUrl}`,
      method: req.method,
      headers,
      // fossee.in's IPv6 path blackholes from some networks; Node's
      // family-autoselect then fails the whole request (ETIMEDOUT with
      // an empty message). IPv4 forced — verified working.
      family: 4,
    },
    (proxyRes) => {
      responded = true;
      res.writeHead(proxyRes.statusCode || 502, {
        ...proxyRes.headers,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      });
      proxyRes.pipe(res);
    }
  );
  proxyReq.on('error', (err) => {
    if (!responded && !res.headersSent && canFallbackTo(reqUrl, state, 'local')) {
      state.fallbackTried = true;
      console.warn(`[Desktop] Remote compiler unreachable (${err.message}) — falling back to local compiler`);
      proxyToLocal(req, res, backendPort, body, state);
      return;
    }
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: 'Remote backend unreachable',
        details: [err.code, err.message].filter(Boolean).join(': ') || 'network error',
      }));
    }
  });
  if (body !== null) proxyReq.end(body);
  else req.pipe(proxyReq);
}

function proxyToLocal(req, res, backendPort, body, state) {
  const reqUrl = req.url || '/';
  // Compiler-role local backend mounts lib routes under /api/compile/*;
  // the offline single-service backend serves them at /api/lib-* directly.
  const localPath = (localBackendRole(currentSettings) === 'compiler' && reqUrl.startsWith('/api/lib-'))
    ? reqUrl.replace(/^\/api\/lib-/, '/api/compile/lib-')
    : reqUrl;

  const headers = { ...req.headers };
  if (body !== null) headers['content-length'] = String(body.length);

  let responded = false;
  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: backendPort,
      path: localPath,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      responded = true;
      res.writeHead(proxyRes.statusCode || 502, {
        ...proxyRes.headers,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      });
      proxyRes.pipe(res);
    }
  );
  proxyReq.on('error', (err) => {
    if (!responded && !res.headersSent && canFallbackTo(reqUrl, state, 'remote')) {
      state.fallbackTried = true;
      console.warn(`[Desktop] Local compiler unavailable (${err.message}) — falling back to remote compiler`);
      proxyToRemote(req, res, backendPort, body, state);
      return;
    }
    if (!res.headersSent) {
      const hint = currentCliContext && !currentCliContext.cliPath
        ? ' No local arduino-cli found — install the compiler pack in Settings, or switch Compiler Mode to Remote.'
        : '';
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Local backend unavailable', details: err.message + hint }));
    }
  });
  if (body !== null) proxyReq.end(body);
  else req.pipe(proxyReq);
}

async function proxyRequest(req, res, backendPort) {
  const reqUrl = req.url || '/';
  let body = null;
  if (isCompileRoute(reqUrl)) {
    // Buffer first so the request can be retried on the fallback side.
    body = await readRequestBody(req, MAX_COMPILE_BODY_BYTES);
    if (body === null) {
      if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Compile request too large or unreadable' }));
      }
      return;
    }
  }
  const state = { fallbackTried: false };
  if (shouldUseRemote(currentSettings, reqUrl, localCliAvailableNow())) {
    proxyToRemote(req, res, backendPort, body, state);
  } else {
    proxyToLocal(req, res, backendPort, body, state);
  }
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
    width: 1080,
    height: 780,
    minWidth: 880,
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
          click: () => shell.openExternal(`http://127.0.0.1:${gatewayUiPort()}/`),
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
  const getCliCtx = () => resolveLocalCliContext();
  const getCli = () => getCliCtx().cliPath;

  ipcMain.handle('desktop:get-settings', () => currentSettings);
  ipcMain.handle('desktop:save-settings', async (_ev, next) => {
    const prevGatewayPort = currentSettings && currentSettings.gatewayPort;
    currentSettings = saveSettings(userData, next);
    await startBackend(getResourcesRoot(), activeBackendPort);
    const newGatewayPort = currentSettings.gatewayPort || 5030;
    if (prevGatewayPort && prevGatewayPort !== newGatewayPort) {
      stopGateway();
      startGateway(getResourcesRoot(), newGatewayPort);
    }
    return currentSettings;
  });
  // Fully async: `core list` can take seconds (index downloads) and must
  // never block the main process — sync exec here froze every window
  // ("Not Responding") each time Settings opened.
  ipcMain.handle('desktop:probe-cli', async (_ev, customPath) => {
    const hostDetected = detectHostArduinoCli(customPath);
    const builtinPath = getBuiltinCliPath(userData);
    const bundledPath = getBundledCliPath(getResourcesRoot());
    const ctx = getCliCtx();
    let cores = [];
    if (ctx.cliPath) {
      try {
        const parsed = await runCliJson(ctx.cliPath, ['core', 'list'], ctx, { timeout: 45000 });
        // arduino-cli 1.5.x: installed cores are under `platforms` with
        // {id, installed_version}; older shapes used `installed`/`cores`.
        cores = (parsed.installed || parsed.platforms || parsed.cores || []).map((c) => ({
          id: c.id || c.name || '',
          version: c.version || c.installed_version || '',
        }));
      } catch {}
    }
    const [builtinVer, bundledVer, hostVer] = await Promise.all([
      cliVersion(builtinPath),
      cliVersion(bundledPath),
      hostDetected.found ? cliVersion(hostDetected.path) : Promise.resolve(''),
    ]);
    return {
      host: { ...hostDetected, version: hostVer || hostDetected.version },
      builtin: { found: fs.existsSync(builtinPath), path: builtinPath, version: builtinVer },
      bundled: { found: Boolean(bundledPath) && fs.existsSync(bundledPath), path: bundledPath, version: bundledVer },
      active: { path: ctx.cliPath, source: ctx.source },
      cores,
    };
  });
  ipcMain.handle('desktop:install-builtin-cli', () => installBuiltinArduinoCli(userData));
  ipcMain.handle('desktop:install-compiler-pack', async (event) => {
    const result = await installCompilerPack(userData, currentSettings, getResourcesRoot(), (p) => {
      try { event.sender.send('desktop:compiler-pack-progress', p); } catch {}
    });
    // CLI availability may have changed — refresh the local backend so
    // the new binary/context is what local compiles actually use.
    await startBackend(getResourcesRoot(), activeBackendPort);
    return result;
  });
  ipcMain.handle('desktop:install-core', async (_ev, coreId) => {
    const ctx = getCliCtx();
    if (!ctx.cliPath) {
      throw new Error('arduino-cli not available — install the compiler pack or the built-in CLI in Settings first');
    }
    await ensureCliConfig(ctx.cliPath, ctx).catch(() => {});
    await runCliText(ctx.cliPath, ['core', 'update-index'], ctx);
    return runCliText(ctx.cliPath, ['core', 'install', String(coreId || '')], ctx);
  });
  ipcMain.handle('desktop:list-libs', () => runCliJson(getCli(), ['lib', 'list'], getCliCtx()));
  ipcMain.handle('desktop:search-libs', (_ev, query) => runCliJson(getCli(), ['lib', 'search', String(query || '')], getCliCtx()));
  ipcMain.handle('desktop:install-lib', (_ev, name) => runCliText(getCli(), ['lib', 'install', String(name || '')], getCliCtx()));
  ipcMain.handle('desktop:uninstall-lib', (_ev, name) => runCliText(getCli(), ['lib', 'uninstall', String(name || '')], getCliCtx()));
  ipcMain.handle('desktop:update-all-cores', async () => {
    const ctx = getCliCtx();
    if (!ctx.cliPath) {
      throw new Error('arduino-cli not available — install the compiler pack or the built-in CLI (section 2) first');
    }
    await ensureCliConfig(ctx.cliPath, ctx).catch(() => {});
    let out = await runCliText(ctx.cliPath, ['core', 'update-index'], ctx);
    for (const core of COMPILER_PACK_CORES) {
      out += `\n--- ${core} ---\n`;
      out += await runCliText(ctx.cliPath, ['core', 'install', core], ctx);
    }
    return out;
  });
  ipcMain.handle('desktop:open-gateway-window', () => { openGatewayWindow(); return { ok: true }; });
  ipcMain.handle('desktop:export-settings', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: 'openhw-studio-settings.json',
      filters: [{ name: 'OpenHW Studio Settings', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { canceled: true };
    fs.writeFileSync(filePath, JSON.stringify({
      app: 'openhw-studio-desktop',
      exportedAt: new Date().toISOString(),
      settings: currentSettings,
    }, null, 2));
    return { canceled: false, path: filePath };
  });
  ipcMain.handle('desktop:import-settings', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'OpenHW Studio Settings', extensions: ['json'] }],
    });
    if (canceled || !filePaths || !filePaths.length) return { canceled: true };
    const parsed = JSON.parse(fs.readFileSync(filePaths[0], 'utf8'));
    const incoming = (parsed && parsed.settings) || parsed;
    const prevGatewayPort = currentSettings && currentSettings.gatewayPort;
    currentSettings = saveSettings(userData, incoming);
    await startBackend(getResourcesRoot(), activeBackendPort);
    const newGatewayPort = currentSettings.gatewayPort || 5030;
    if (prevGatewayPort && prevGatewayPort !== newGatewayPort) {
      stopGateway();
      startGateway(getResourcesRoot(), newGatewayPort);
    }
    return { canceled: false, path: filePaths[0], settings: currentSettings };
  });
  ipcMain.handle('desktop:backup-data', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      defaultPath: `openhw-studio-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`,
      filters: [{ name: 'OpenHW Studio Backup', extensions: ['tar.gz'] }],
    });
    if (canceled || !filePath) return { canceled: true };
    await new Promise((resolve, reject) => {
      const child = spawn('tar', ['-czf', filePath, '-C', userData, '.']);
      let errBuf = '';
      child.stderr.on('data', (d) => { errBuf += d.toString(); });
      child.on('error', reject);
      child.on('close', (code) => (code === 0
        ? resolve()
        : reject(new Error(`tar failed (exit ${code}): ${errBuf.trim() || 'unknown error'}`))));
    });
    return { canceled: false, path: filePath, size: fs.statSync(filePath).size };
  });
  ipcMain.handle('desktop:reset-settings', async () => {
    const prevGatewayPort = currentSettings && currentSettings.gatewayPort;
    currentSettings = saveSettings(userData, { ...DEFAULT_SETTINGS });
    await startBackend(getResourcesRoot(), activeBackendPort);
    const newGatewayPort = currentSettings.gatewayPort || 5030;
    if (prevGatewayPort && prevGatewayPort !== newGatewayPort) {
      stopGateway();
      startGateway(getResourcesRoot(), newGatewayPort);
    }
    return currentSettings;
  });
  ipcMain.handle('desktop:open-data-folder', () => shell.openPath(userData));
  ipcMain.handle('desktop:open-gateway-gui', () => shell.openExternal(`http://127.0.0.1:${gatewayUiPort()}/`));
  ipcMain.handle('desktop:gateway-status', () => new Promise((resolve) => {
    const configuredPort = currentSettings.gatewayPort || 5030;
    const port = gatewayProc ? gatewayUiPort() : configuredPort;
    const fallback = Boolean(gatewayProc && activeGatewayPort && activeGatewayPort !== configuredPort);
    const done = (running) => resolve({ running, port, configuredPort, fallback });
    const req = http.get(`http://127.0.0.1:${port}/api/status`, { timeout: 600 }, (res) => {
      res.resume();
      // Our process on its effective port is authoritative; a 200 on the
      // configured port with no live process of ours means a foreign
      // gateway is occupying it (running=false, portBusy hints in UI).
      done(res.statusCode === 200 && Boolean(gatewayProc));
    });
    req.on('error', () => done(Boolean(gatewayProc && activeGatewayPort)));
    req.on('timeout', () => { req.destroy(); done(Boolean(gatewayProc && activeGatewayPort)); });
  }));
  ipcMain.handle('desktop:gateway-start', () => startGateway(getResourcesRoot(), currentSettings.gatewayPort || 5030));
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
  await startBackend(resourcesRoot, activeBackendPort);
  if (backendProc) {
    const ready = await waitForLocalBackend(activeBackendPort);
    console.log(ready ? '[Desktop] Local backend ready' : '[Desktop] Local backend not ready yet (continuing)');
  }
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

  // window.open(): external sites (docs/help links) go to the system
  // browser; internal app pages (/bugs, /components-status, …) open in
  // a normal in-app window. Without this, external links spawned a
  // bare Electron window with Electron's default chrome.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.startsWith(`http://127.0.0.1:${activeUiPort}`)) {
      shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    }
    return { action: 'allow' };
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
