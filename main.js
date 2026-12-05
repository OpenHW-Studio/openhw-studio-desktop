const { app, BrowserWindow, session } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

let mainWindow = null;
let backendProc = null;
let gatewayProc = null;
let uiServer = null;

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

function startGateway(resourcesRoot) {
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
      GATEWAY_PORT: process.env.GATEWAY_PORT || '5030',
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

function startBackend(resourcesRoot, backendPort) {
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

  backendProc = spawn(process.execPath, [entry], {
    cwd: backendDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(backendPort),
      DATA_ROOT: dataRoot,
      EXAMPLES_DIR: fs.existsSync(examplesDir) ? examplesDir : '',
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

function startStaticAndProxyServer(resourcesRoot, uiPort, backendPort) {
  const distDir = path.join(resourcesRoot, 'frontend');
  const indexHtml = path.join(distDir, 'index.html');

  return new Promise((resolve) => {
    uiServer = http.createServer((req, res) => {
      const reqUrl = req.url || '/';

      // Proxy /api and /auth requests to local backend process
      if (reqUrl.startsWith('/api') || reqUrl.startsWith('/auth')) {
        const proxyReq = http.request(
          {
            hostname: '127.0.0.1',
            port: backendPort,
            path: reqUrl,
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
        return;
      }

      // Serve built frontend static files with COOP/COEP for SharedArrayBuffer WASM workers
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

function stopChildren() {
  if (gatewayProc) {
    try { gatewayProc.kill('SIGTERM'); } catch {}
    gatewayProc = null;
  }
  if (backendProc) {
    try { backendProc.kill('SIGTERM'); } catch {}
    backendProc = null;
  }
  if (uiServer) {
    try { uiServer.close(); } catch {}
    uiServer = null;
  }
}

async function createWindow() {
  const resourcesRoot = getResourcesRoot();
  const uiPort = await getFreePort(4173);
  const backendPort = await getFreePort(5000);

  startGateway(resourcesRoot);
  startBackend(resourcesRoot, backendPort);
  await startStaticAndProxyServer(resourcesRoot, uiPort, backendPort);

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...(details.responseHeaders || {}) };
    headers['Cross-Origin-Opener-Policy'] = ['same-origin'];
    headers['Cross-Origin-Embedder-Policy'] = ['require-corp'];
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

  await mainWindow.loadURL(`http://127.0.0.1:${uiPort}/simulator`);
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

