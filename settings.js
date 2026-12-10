const { execFile, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const https = require('https');
const path = require('path');
const util = require('util');

const execFileAsync = util.promisify(execFile);

// Pinned arduino-cli version. Keep in sync with scripts/stage-cli.sh
// (ARDUINO_CLI_VERSION) — that script bundles this exact binary into
// resources/cli/ for the installer; the runtime downloader below is only
// a fallback for builds staged without it.
const ARDUINO_CLI_VERSION = '1.5.1';

const CORE_INDEX_URLS = [
  'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json',
  'https://espressif.github.io/arduino-esp32/package_esp32_index.json',
  'https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json',
];

// Mirrors openhw-studio-backend/Dockerfile.compiler (AVR + RP2040 + ESP32
// pinned + STM32). Downloads are several GB total — done once, on demand,
// into userData — never baked into the installer.
const COMPILER_PACK_CORES = [
  'arduino:avr',
  'rp2040:rp2040',
  'esp32:esp32@3.3.10',
  'STMicroelectronics:stm32',
];

const DEFAULT_SETTINGS = {
  // 'online'  — real OpenHW server (login, community, classroom, cloud
  //             projects, examples). The default: desktop is a client of
  //             the hosted backend.
  // 'offline' — bundled local backend only. Simulator + compiler +
  //             bundled examples work; login/community/classroom do not
  //             (no DB — user explicitly opted out of the server).
  connectionMode: 'online',
  remoteUrl: 'https://openhw-studio.fossee.in',
  // Compiler source, independent of connectionMode:
  //   'remote'  — hosted compiler worker via the real backend
  //   'host'    — arduino-cli already installed on this machine
  //   'builtin' — arduino-cli managed by this app (shipped binary or
  //               downloaded into userData) + cores installed on demand
  //   'browser' — in-app WASM compiler first; backend only as fallback
  compilerMode: 'remote',
  // When the selected compiler source is unreachable, retry compile/lib
  // requests against another available source (remote <-> local CLI).
  compilerFallback: true,
  hostArduinoCliPath: '',
  gatewayPort: 5030,
};

function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  // Migrate pre-rework settings (key off the RAW object: the spread above
  // already filled connectionMode from defaults). local -> offline, else online.
  if (!raw || !raw.connectionMode) {
    s.connectionMode = raw && raw.backendMode === 'local' ? 'offline' : 'online';
  }
  if (s.connectionMode !== 'offline') s.connectionMode = 'online';
  if (!['remote', 'host', 'builtin', 'browser'].includes(s.compilerMode)) {
    s.compilerMode = 'remote';
  }
  s.compilerFallback = s.compilerFallback !== false;
  if (!s.remoteUrl) s.remoteUrl = DEFAULT_SETTINGS.remoteUrl;
  if (!Number.isFinite(s.gatewayPort) || s.gatewayPort <= 0) s.gatewayPort = 5030;
  // Keep a derived legacy field so settings.json stays intelligible to
  // older builds (downgrade safety). Current code reads connectionMode.
  s.backendMode = s.connectionMode === 'offline'
    ? 'local'
    : (s.compilerMode === 'host' || s.compilerMode === 'builtin' ? 'hybrid' : 'remote');
  return s;
}

function getSettingsPath(userDataDir) {
  return path.join(userDataDir, 'settings.json');
}

function loadSettings(userDataDir) {
  const file = getSettingsPath(userDataDir);
  try {
    if (fs.existsSync(file)) {
      return normalizeSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
    }
  } catch (err) {
    console.warn('[Settings] Failed to load settings:', err.message);
  }
  return { ...DEFAULT_SETTINGS, backendMode: 'remote' };
}

function saveSettings(userDataDir, next) {
  const merged = normalizeSettings({ ...loadSettings(userDataDir), ...(next || {}) });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(getSettingsPath(userDataDir), JSON.stringify(merged, null, 2));
  return merged;
}

// --- routing (pure; unit-testable without Electron) ---

function isCompileRoute(url) {
  return url.startsWith('/api/compile') || url.startsWith('/api/lib-');
}

// Where should this request go? Non-compiler routes follow connectionMode
// (online = always the real backend). Compile/lib routes follow
// compilerMode, falling back to the other side only when enabled and the
// local CLI is actually missing/unusable.
function shouldUseRemote(settings, url, localCliAvailable) {
  const s = normalizeSettings(settings);
  if (!isCompileRoute(url)) return s.connectionMode === 'online';
  if (s.compilerMode === 'remote') return true;
  if (s.compilerMode === 'host' || s.compilerMode === 'builtin') {
    if (localCliAvailable) return false;
    return s.compilerFallback && s.connectionMode === 'online';
  }
  // 'browser': frontend compiles in-app first; a backend compile request
  // reaching us is already a fallback request — send it wherever the
  // connection mode points.
  return s.connectionMode === 'online';
}

// Spawn the bundled backend when offline (full local show), when a local
// CLI is the selected compiler, or — with fallback on — in just about
// every case where any usable CLI exists, so remote->local compiler
// fallback is warm and ready. Pure remote setups skip the process.
function needsLocalBackend(settings, anyCliAvailable) {
  const s = normalizeSettings(settings);
  if (s.connectionMode === 'offline') return true;
  if (s.compilerMode === 'host' || s.compilerMode === 'builtin') return true;
  return s.compilerFallback && Boolean(anyCliAvailable);
}

// '' = single-service local backend (offline; mounts everything, degraded
// DB). 'compiler' = compile/lib routes only, no DB/auth (online mode's
// local compiler worker).
function localBackendRole(settings) {
  return normalizeSettings(settings).connectionMode === 'offline' ? '' : 'compiler';
}

// --- arduino-cli resolution ---
//
// Context = which binary + which HOME/config it must use. arduino-cli
// (1.5.x) defaults config+data to $HOME/.arduino15/, and the bundled
// backend spawns it bare (process env only), so:
//   builtin/bundled -> HOME=<userData>/cli-home (explicit --config-file
//                      for our own CLI calls; HOME redirect covers the
//                      backend's bare calls). Self-contained, survives
//                      app updates, never touches the user's ~/.arduino15.
//   host            -> inherit the user's real HOME untouched (their
//                      existing cores/config keep working); no flag.

function getBuiltinCliPath(userDataDir) {
  const bin = process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';
  return path.join(userDataDir, 'bin', bin);
}

function getBundledCliPath(resourcesRoot) {
  if (!resourcesRoot) return '';
  const bin = process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';
  return path.join(resourcesRoot, 'cli', bin);
}

function getCliHomeDir(userDataDir) {
  return path.join(userDataDir, 'cli-home');
}

function getCliConfigFile(userDataDir) {
  return path.join(getCliHomeDir(userDataDir), '.arduino15', 'arduino-cli.yaml');
}

function detectHostArduinoCli(customPath) {
  const candidates = [];
  if (customPath && customPath.trim()) candidates.push(customPath.trim());
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where', ['arduino-cli'], { encoding: 'utf8', timeout: 2000 }).trim();
      if (out) candidates.push(out.split(/\r?\n/)[0].trim());
    } catch {}
  } else {
    try {
      const out = execFileSync('which', ['arduino-cli'], { encoding: 'utf8', timeout: 2000 }).trim();
      if (out) candidates.push(out);
    } catch {}
    candidates.push(
      '/usr/local/bin/arduino-cli',
      '/usr/bin/arduino-cli',
      path.join(process.env.HOME || '', 'bin', 'arduino-cli'),
      path.join(process.env.HOME || '', '.local', 'bin', 'arduino-cli')
    );
  }

  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      try {
        const ver = execFileSync(p, ['version'], { encoding: 'utf8', timeout: 3000 }).trim();
        return { found: true, path: p, version: ver };
      } catch {
        return { found: true, path: p, version: 'detected' };
      }
    }
  }
  return { found: false, path: '', version: '' };
}

function builtinContext(userDataDir, resourcesRoot) {
  const user = getBuiltinCliPath(userDataDir);
  const bundled = getBundledCliPath(resourcesRoot);
  const hit = fs.existsSync(user)
    ? { cliPath: user, source: 'builtin' }
    : (bundled && fs.existsSync(bundled) ? { cliPath: bundled, source: 'bundled' } : null);
  return {
    ...(hit || { cliPath: '', source: 'builtin' }),
    homeDir: getCliHomeDir(userDataDir),
    configFile: getCliConfigFile(userDataDir),
  };
}

function hostContext(userDataDir, settings) {
  const info = detectHostArduinoCli(settings.hostArduinoCliPath);
  return {
    cliPath: info.found ? info.path : '',
    source: 'host',
    homeDir: null,
    configFile: null,
  };
}

// Any usable CLI for fallback/local-compiler purposes. Order matters:
// a user-downloaded builtin was explicitly installed by the app, so it
// wins; next the HOST cli (its ~/.arduino15 already has cores + library
// indexes, so local fallback compiles/searches work immediately);
// the shipped binary last (its app-owned cli-home starts empty —
// first `lib search`/`core list` there downloads indexes and first
// local compiles fail until the Compiler Pack installs cores).
// The selected 'builtin' mode is unaffected (cliContextFor).
function anyCliContext(userDataDir, settings, resourcesRoot) {
  const s = normalizeSettings(settings);
  const userBin = getBuiltinCliPath(userDataDir);
  if (fs.existsSync(userBin)) {
    return {
      cliPath: userBin,
      source: 'builtin',
      homeDir: getCliHomeDir(userDataDir),
      configFile: getCliConfigFile(userDataDir),
    };
  }
  const h = hostContext(userDataDir, s);
  if (h.cliPath) return h;
  return builtinContext(userDataDir, resourcesRoot); // bundled shipped, or empty context
}

// Context for the *selected* compilerMode ('remote'/'browser' resolve to
// the fallback-available any-CLI context).
function cliContextFor(userDataDir, settings, resourcesRoot) {
  const s = normalizeSettings(settings);
  if (s.compilerMode === 'builtin') return builtinContext(userDataDir, resourcesRoot);
  if (s.compilerMode === 'host') return hostContext(userDataDir, s);
  return anyCliContext(userDataDir, s, resourcesRoot);
}

// Back-compat: selected-mode CLI path only ('' for remote/browser).
function resolveActiveArduinoCli(userDataDir, settings, resourcesRoot) {
  const s = normalizeSettings(settings);
  if (s.compilerMode === 'builtin') return builtinContext(userDataDir, resourcesRoot).cliPath;
  if (s.compilerMode === 'host') return hostContext(userDataDir, s).cliPath;
  return '';
}

function cliArgsWithContext(args, ctx) {
  return ctx && ctx.configFile ? ['--config-file', ctx.configFile, ...args] : [...args];
}

function cliEnvWithContext(ctx) {
  if (ctx && ctx.homeDir) {
    // USERPROFILE covers Windows (Go's os.UserHomeDir); HOME covers POSIX.
    return { ...process.env, HOME: ctx.homeDir, USERPROFILE: ctx.homeDir };
  }
  return process.env;
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'OpenHW-Studio-Desktop' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return downloadFile(res.headers.location, dest).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
    });
    req.on('error', reject);
  });
}

function arduinoCliDownloadUrl() {
  let osPart = 'Linux';
  if (process.platform === 'win32') osPart = 'Windows';
  else if (process.platform === 'darwin') osPart = 'macOS';
  let archPart = '64bit';
  if (process.arch === 'arm64') archPart = 'ARM64';
  const ext = process.platform === 'win32' ? 'zip' : 'tar.gz';
  return `https://downloads.arduino.cc/arduino-cli/arduino-cli_${ARDUINO_CLI_VERSION}_${osPart}_${archPart}.${ext}`;
}

// Fallback when the installer was staged without resources/cli/: fetch
// the pinned CLI into <userData>/bin. Never used when a bundled/host CLI
// is already available (installCompilerPack checks those first).
async function installBuiltinArduinoCli(userDataDir) {
  const binDir = path.join(userDataDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const targetBin = getBuiltinCliPath(userDataDir);

  const ext = process.platform === 'win32' ? 'zip' : 'tar.gz';
  const archive = path.join(userDataDir, `arduino-cli.${ext}`);

  await downloadFile(arduinoCliDownloadUrl(), archive);

  if (ext === 'tar.gz') {
    await execFileAsync('tar', ['-xzf', archive, '-C', binDir, 'arduino-cli']);
    fs.chmodSync(targetBin, 0o755);
  } else {
    await execFileAsync('powershell', [
      '-NoProfile',
      '-Command',
      `Expand-Archive -Path '${archive}' -DestinationPath '${binDir}' -Force`,
    ]);
  }
  try { fs.unlinkSync(archive); } catch {}

  const ver = execFileSync(targetBin, ['version'], { encoding: 'utf8', timeout: 5000 }).trim();
  return { ok: true, path: targetBin, version: ver };
}

async function runCliJson(cliPath, args, ctx, opts = {}) {
  if (!cliPath || !fs.existsSync(cliPath)) {
    throw new Error('arduino-cli is not available for the selected compiler mode');
  }
  const withFormat = args.includes('--format') ? args : [...args, '--format', 'json'];
  const { stdout } = await execFileAsync(cliPath, cliArgsWithContext(withFormat, ctx), {
    maxBuffer: 16 * 1024 * 1024,
    timeout: opts.timeout || 60000,
    env: cliEnvWithContext(ctx),
  });
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start !== -1 && end !== -1) {
    return JSON.parse(stdout.slice(start, end + 1));
  }
  return JSON.parse(stdout);
}

// Async `arduino-cli version` (never block the Electron main process
// with sync exec — that's what made the app show "Not Responding"
// whenever the Settings panel probed the CLI/cores).
async function cliVersion(cliPath) {
  if (!cliPath || !fs.existsSync(cliPath)) return '';
  try {
    const { stdout } = await execFileAsync(cliPath, ['version'], { timeout: 5000 });
    return stdout.trim();
  } catch {
    return 'installed';
  }
}

async function runCliText(cliPath, args, ctx) {
  if (!cliPath || !fs.existsSync(cliPath)) {
    throw new Error('arduino-cli is not available for the selected compiler mode');
  }
  const { stdout, stderr } = await execFileAsync(cliPath, cliArgsWithContext(args, ctx), {
    maxBuffer: 16 * 1024 * 1024,
    env: cliEnvWithContext(ctx),
  });
  return (stdout || '') + (stderr || '');
}

// Streaming variant for long installs: onLine fires per output line so
// the settings window can show live progress instead of a frozen spinner.
function runCliStreaming(cliPath, args, ctx, onLine) {
  return new Promise((resolve, reject) => {
    if (!cliPath || !fs.existsSync(cliPath)) {
      return reject(new Error('arduino-cli is not available for the selected compiler mode'));
    }
    const child = spawn(cliPath, cliArgsWithContext(args, ctx), { env: cliEnvWithContext(ctx) });
    const tail = [];
    let buf = '';
    const pump = (chunk) => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.trim()) { tail.push(line); if (tail.length > 40) tail.shift(); }
        if (onLine) onLine(line);
      }
    };
    child.stdout.on('data', pump);
    child.stderr.on('data', pump);
    child.on('error', reject);
    child.on('close', (code) => {
      if (buf.trim()) { tail.push(buf.trim()); if (onLine) onLine(buf.trim()); }
      if (code === 0) resolve(tail.join('\n'));
      else reject(new Error(`arduino-cli ${args.join(' ')} failed (exit ${code}):\n${tail.slice(-15).join('\n')}`));
    });
  });
}

// Idempotent config prep for a CLI context: init the app-owned config
// file if missing (never --overwrite an existing one), then ensure the
// third-party board index URLs are present. Host contexts only get the
// URL set (their config/init is the user's own business).
async function ensureCliConfig(cliPath, ctx, onLine) {
  if (ctx && ctx.configFile) {
    if (!fs.existsSync(ctx.configFile)) {
      fs.mkdirSync(path.dirname(ctx.configFile), { recursive: true });
      await runCliStreaming(cliPath, ['config', 'init'], ctx, onLine);
    }
  }
  await runCliStreaming(cliPath, [
    'config', 'set', 'board_manager.additional_urls', ...CORE_INDEX_URLS,
  ], ctx, onLine);
}

// One-click compiler pack: usable CLI (bundled shipped copy -> already
// downloaded builtin -> host if selected -> pinned download) + config +
// index + all cores. Progress events: {step, status, message, time}.
async function installCompilerPack(userDataDir, settings, resourcesRoot, onProgress) {
  const s = normalizeSettings(settings);
  const emit = (step, status, message) => {
    if (onProgress) onProgress({ step, status, message: message || '', time: Date.now() });
  };
  const line = (l) => emit('output', 'running', l);

  let ctx = builtinContext(userDataDir, resourcesRoot);
  if (!ctx.cliPath && s.compilerMode === 'host') ctx = hostContext(userDataDir, s);
  if (!ctx.cliPath) {
    emit('cli', 'running', `Downloading arduino-cli ${ARDUINO_CLI_VERSION} (pinned)…`);
    await installBuiltinArduinoCli(userDataDir);
    ctx = builtinContext(userDataDir, resourcesRoot);
  }
  if (!ctx.cliPath) throw new Error('arduino-cli installation failed: binary not found after download');

  emit('cli', 'running', `Using arduino-cli from ${ctx.source}: ${ctx.cliPath}`);
  const version = await runCliText(ctx.cliPath, ['version'], ctx);
  emit('cli', 'ok', version.trim());

  emit('config', 'running', 'Preparing arduino-cli config (board index URLs)…');
  await ensureCliConfig(ctx.cliPath, ctx, line);
  emit('config', 'ok', 'Config ready');

  emit('index', 'running', 'Updating board/library indexes…');
  await runCliStreaming(ctx.cliPath, ['core', 'update-index'], ctx, line);
  emit('index', 'ok', 'Indexes updated');

  for (const core of COMPILER_PACK_CORES) {
    emit(`core:${core}`, 'running', `Installing ${core} (several hundred MB, several minutes)…`);
    await runCliStreaming(ctx.cliPath, ['core', 'install', core], ctx, line);
    emit(`core:${core}`, 'ok', `${core} installed`);
  }

  emit('done', 'ok', 'Compiler pack ready. Set Compiler Mode to Built-in to compile fully offline.');
  return { ok: true, cliPath: ctx.cliPath, source: ctx.source, cores: [...COMPILER_PACK_CORES] };
}

module.exports = {
  ARDUINO_CLI_VERSION,
  COMPILER_PACK_CORES,
  CORE_INDEX_URLS,
  DEFAULT_SETTINGS,
  normalizeSettings,
  loadSettings,
  saveSettings,
  // routing
  isCompileRoute,
  shouldUseRemote,
  needsLocalBackend,
  localBackendRole,
  // cli resolution
  getBuiltinCliPath,
  getBundledCliPath,
  getCliHomeDir,
  getCliConfigFile,
  detectHostArduinoCli,
  builtinContext,
  hostContext,
  anyCliContext,
  cliContextFor,
  resolveActiveArduinoCli,
  cliArgsWithContext,
  cliEnvWithContext,
  // cli execution / install
  arduinoCliDownloadUrl,
  cliVersion,
  installBuiltinArduinoCli,
  runCliJson,
  runCliText,
  runCliStreaming,
  ensureCliConfig,
  installCompilerPack,
};
