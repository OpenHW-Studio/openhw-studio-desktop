const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const path = require('path');
const util = require('util');

const execFileAsync = util.promisify(execFile);

const DEFAULT_SETTINGS = {
  backendMode: 'remote', // 'remote' | 'hybrid' | 'local'
  remoteUrl: 'https://openhw-studio.fossee.in',
  compilerMode: 'remote', // 'remote' | 'host' | 'builtin' | 'browser'
  hostArduinoCliPath: '',
  gatewayPort: 5030,
};

function getSettingsPath(userDataDir) {
  return path.join(userDataDir, 'settings.json');
}

function loadSettings(userDataDir) {
  const file = getSettingsPath(userDataDir);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { ...DEFAULT_SETTINGS, ...parsed };
    }
  } catch (err) {
    console.warn('[Settings] Failed to load settings:', err.message);
  }
  return { ...DEFAULT_SETTINGS };
}

function saveSettings(userDataDir, next) {
  const merged = { ...DEFAULT_SETTINGS, ...next };
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(getSettingsPath(userDataDir), JSON.stringify(merged, null, 2));
  return merged;
}

function getBuiltinCliPath(userDataDir) {
  const bin = process.platform === 'win32' ? 'arduino-cli.exe' : 'arduino-cli';
  return path.join(userDataDir, 'bin', bin);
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

function resolveActiveArduinoCli(userDataDir, settings) {
  if (settings.compilerMode === 'builtin') {
    const p = getBuiltinCliPath(userDataDir);
    if (fs.existsSync(p)) return p;
  }
  if (settings.compilerMode === 'host') {
    const info = detectHostArduinoCli(settings.hostArduinoCliPath);
    if (info.found) return info.path;
  }
  return '';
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

async function installBuiltinArduinoCli(userDataDir) {
  const binDir = path.join(userDataDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const targetBin = getBuiltinCliPath(userDataDir);

  let osPart = 'Linux';
  if (process.platform === 'win32') osPart = 'Windows';
  else if (process.platform === 'darwin') osPart = 'macOS';

  let archPart = '64bit';
  if (process.arch === 'arm64') archPart = 'ARM64';

  const ext = process.platform === 'win32' ? 'zip' : 'tar.gz';
  const url = `https://downloads.arduino.cc/arduino-cli/arduino-cli_latest_${osPart}_${archPart}.${ext}`;
  const archive = path.join(userDataDir, `arduino-cli.${ext}`);

  await downloadFile(url, archive);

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

async function runCliJson(cliPath, args) {
  if (!cliPath || !fs.existsSync(cliPath)) {
    throw new Error('arduino-cli is not available for the selected compiler mode');
  }
  const { stdout } = await execFileAsync(cliPath, [...args, '--format', 'json'], { maxBuffer: 16 * 1024 * 1024 });
  const start = stdout.indexOf('{');
  const end = stdout.lastIndexOf('}');
  if (start !== -1 && end !== -1) {
    return JSON.parse(stdout.slice(start, end + 1));
  }
  return JSON.parse(stdout);
}

async function runCliText(cliPath, args) {
  if (!cliPath || !fs.existsSync(cliPath)) {
    throw new Error('arduino-cli is not available for the selected compiler mode');
  }
  const { stdout, stderr } = await execFileAsync(cliPath, args, { maxBuffer: 16 * 1024 * 1024 });
  return (stdout || '') + (stderr || '');
}

module.exports = {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  getBuiltinCliPath,
  detectHostArduinoCli,
  resolveActiveArduinoCli,
  installBuiltinArduinoCli,
  runCliJson,
  runCliText,
};

