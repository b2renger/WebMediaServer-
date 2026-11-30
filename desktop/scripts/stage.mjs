// Prepares what the desktop app carries with it. Run it with the Node that should ship (version 22 or later):
//
//   desktop/src-tauri/binaries/node-<target>[.exe]   that Node runtime itself, started by the app as a "sidecar"
//   desktop/src-tauri/server/                         the server, its pages and its production dependencies
//   desktop/src-tauri/server/bin/ffmpeg[.exe]         ffmpeg, for every live source (pinned build, SHA-256 checked)
//   desktop/src-tauri/server/bin/libndi.dylib         macOS: the NDI library, from the NDI SDK for Apple
//   desktop/src-tauri/redist/NDI-Runtime.exe          Windows: NDI's runtime installer, run by the app's installer
//
// The root "npm install" must have run first: it builds public/vendor/mediasoup-client.js.
// Downloads are kept in desktop/cache/ for the next run.
import { execFileSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.join(here, '..'), root = path.join(desktop, '..'), tauri = path.join(desktop, 'src-tauri');
const fail = (message) => { console.error('stage: ' + message); process.exit(1); };
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const pkg = json(path.join(root, 'package.json')), conf = json(path.join(tauri, 'tauri.conf.json'));
if (conf.version !== pkg.version) fail(`version mismatch: package.json says ${pkg.version}, desktop/src-tauri/tauri.conf.json says ${conf.version}. Set both to the same number.`);
if (+process.versions.node.split('.')[0] < 22) fail(`Node ${process.versions.node} is too old: the server needs Node 22 or later.`);

// ---------- 1. the Node runtime ----------
let target;
try { target = execSync('rustc --print host-tuple', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
catch { target = (/^host:\s*(\S+)/m.exec(execSync('rustc -vV').toString()) || [])[1]; }
if (!target) fail('could not ask rustc for the target platform. Is Rust installed?');
const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
if (!arch || !target.startsWith(arch)) fail(`this Node is built for ${process.arch} but Rust builds for ${target}: use a Node of the same architecture.`);
const binaries = path.join(tauri, 'binaries'), exe = process.platform === 'win32' ? '.exe' : '';
fs.rmSync(binaries, { recursive: true, force: true });
fs.mkdirSync(binaries, { recursive: true });
const node = path.join(binaries, `node-${target}${exe}`);
fs.copyFileSync(process.execPath, node);
fs.chmodSync(node, 0o755);
console.log(`stage: Node ${process.versions.node} (${target}) -> ${path.relative(root, node)}`);

// ---------- 2. the server ----------
const server = path.join(tauri, 'server');
fs.rmSync(server, { recursive: true, force: true });
fs.mkdirSync(server, { recursive: true });
for (const file of ['server.js', 'live.js', 'osc.js', 'ndi.js', 'LICENSE', 'NOTICE.md']) fs.copyFileSync(path.join(root, file), path.join(server, file));
fs.cpSync(path.join(root, 'public'), path.join(server, 'public'), { recursive: true });
if (!fs.existsSync(path.join(server, 'public', 'vendor', 'mediasoup-client.js'))) fail('public/vendor/mediasoup-client.js is missing: run "npm install" (or "npm run build") at the root of the repository first.');
fs.writeFileSync(path.join(server, 'package.json'), JSON.stringify({
  name: 'fragmented-screen-server', version: pkg.version, private: true, type: 'module', license: pkg.license,
  dependencies: { mediasoup: pkg.dependencies.mediasoup, qrcode: pkg.dependencies.qrcode, koffi: pkg.dependencies.koffi },
}, null, 2) + '\n');
// mediasoup's worker is a separate program that npm fetches ready-made or, failing that, compiles (many minutes).
// The root "npm install" already has it: tell this second installation to leave it alone, and copy it below.
const workerName = 'mediasoup-worker' + exe;
const rootWorker = path.join(root, 'node_modules', 'mediasoup', 'worker', 'out', 'Release', workerName);
const env = { ...process.env };
if (fs.existsSync(rootWorker)) env.MEDIASOUP_WORKER_BIN = rootWorker;
execSync('npm install --omit=dev --no-audit --no-fund --no-package-lock', { cwd: server, stdio: 'inherit', env });

// ---------- 3. keep only what runs ----------
const modules = path.join(server, 'node_modules');
fs.rmSync(path.join(modules, '.bin'), { recursive: true, force: true });
fs.rmSync(path.join(modules, '.package-lock.json'), { force: true });
// mediasoup: its worker is a separate program; npm fetched it ready-made (or built it). Its sources are not needed.
const worker = path.join(modules, 'mediasoup', 'worker'), release = path.join(worker, 'out', 'Release');
const builtWorker = [path.join(release, workerName), rootWorker].find((file) => fs.existsSync(file));
if (!builtWorker) fail(`${workerName} not found: the mediasoup installation did not produce its worker.`);
const kept = fs.readFileSync(builtWorker);
fs.rmSync(worker, { recursive: true, force: true });
fs.mkdirSync(release, { recursive: true });
fs.writeFileSync(path.join(release, workerName), kept, { mode: 0o755 });

// ---------- 4. ffmpeg and NDI: nothing to install for live sources ----------
const cache = path.join(desktop, 'cache'), bin = path.join(server, 'bin');
fs.mkdirSync(cache, { recursive: true });
fs.mkdirSync(bin, { recursive: true });
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function download(urls, file, check) {
  if (fs.existsSync(file) && check(file)) return file;
  let last;
  for (const url of urls) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fs.writeFileSync(file + '.part', Buffer.from(await res.arrayBuffer()));
      fs.renameSync(file + '.part', file);
      if (!check(file)) throw new Error('the downloaded file failed its check');
      console.log(`stage: downloaded ${url}`);
      return file;
    } catch (e) { last = `${url}: ${e.message}`; console.log(`stage: ${last}`); }
  }
  fail(`could not download ${path.basename(file)} (${last})`);
}
// The system's own bsdtar reads zip archives on Windows 10+ and macOS (a GNU tar earlier in the PATH would not).
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';

// ffmpeg 9.0.2, GPL v3 builds (x264 for the test pattern and NDI, SRT for TouchDesigner). Pinned and checked:
// a new version is a deliberate change of these lines. Where the source code is: NOTICE.md.
const FFMPEG = {
  'win32-x64': { url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip', sha256: '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba', member: 'ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe' },
  'darwin-arm64': { url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/ffmpeg.zip', sha256: 'c8ed4c4e6978a03c485edbfe4e0a5dc2380f8a30bba5150531b31b094492d924', member: 'ffmpeg' },
  'darwin-x64': { url: 'https://ffmpeg.martin-riedl.de/download/macos/amd64/1789931006_9.0.2/ffmpeg.zip', sha256: '7c6b4125b191cbf773832dc51f424cf2b6bb7da43007d1e066f95909e47cacd4', member: 'ffmpeg' },
}[`${process.platform}-${process.arch}`];
if (!FFMPEG) fail(`no ffmpeg build is pinned for ${process.platform}-${process.arch}`);
const ffZip = await download([FFMPEG.url], path.join(cache, `ffmpeg-${FFMPEG.sha256.slice(0, 12)}.zip`), (f) => sha256(f) === FFMPEG.sha256);
const unpacked = fs.mkdtempSync(path.join(cache, 'unpack-'));
execFileSync(tar, ['-xf', ffZip, '-C', unpacked, FFMPEG.member]);
const ffmpegOut = path.join(bin, 'ffmpeg' + exe);
fs.renameSync(path.join(unpacked, FFMPEG.member), ffmpegOut);
fs.chmodSync(ffmpegOut, 0o755);
fs.rmSync(unpacked, { recursive: true, force: true });
fs.copyFileSync(path.join(desktop, 'licenses', 'ffmpeg-GPL-3.0.txt'), path.join(bin, 'ffmpeg-LICENSE.txt'));
console.log(`stage: ffmpeg 9.0.2 -> ${path.relative(root, ffmpegOut)}`);

const inCi = !!process.env.CI;
if (process.platform === 'darwin') {
  // The NDI library, from the NDI SDK for Apple (installed by the build machine; see .github/workflows/desktop.yml).
  // Looked for anywhere under the SDK's folder, as ArtLux's build does: its layout has changed between versions.
  const find = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.name === 'libndi.dylib' && !e.isDirectory() ? [p] : e.isDirectory() && !e.isSymbolicLink() ? find(p) : [];
  });
  const sdk = [process.env.NDI_SDK_DIR, '/Library/NDI SDK for Apple', '/Library/NDI SDK for macOS', '/Library/NDI 6 SDK']
    .filter((d) => d && fs.existsSync(d)).flatMap(find)[0];
  if (sdk) { fs.copyFileSync(sdk, path.join(bin, 'libndi.dylib')); console.log(`stage: NDI library <- ${sdk}`); }
  else if (inCi) fail('libndi.dylib not found: install the NDI SDK for Apple (NDI_SDK_DIR) before staging.');
  else console.log('stage: WARNING: NDI SDK for Apple not installed: this build will need the NDI library on the Mac that runs it.');
}
if (process.platform === 'win32') {
  // NDI's runtime installer. NDI's permanent short link follows the newest v6; the direct link is the fallback
  // (the short-link service has failed on its own before). Its signature must be NDI's.
  const redist = path.join(tauri, 'redist');
  fs.rmSync(redist, { recursive: true, force: true });
  fs.mkdirSync(redist, { recursive: true });
  // Windows PowerShell started from PowerShell 7 (GitHub's default shell) inherits its PSModulePath, finds
  // PowerShell 7's copy of the module that holds Get-AuthenticodeSignature first, and cannot load it:
  // it is started without that variable, so it uses its own modules.
  const psEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
  const signedByNdi = (file) => {
    try {
      const ps = `$s = Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}'; "$($s.Status)|$($s.SignerCertificate.Subject)"`;
      const [status, subject] = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { env: psEnv }).toString().trim().split('|');
      return status === 'Valid' && /vizrt|newtek|\bndi\b/i.test(subject);
    } catch { return false; }
  };
  const got = await download(['https://ndi.link/NDIRedistV6', 'https://downloads.ndi.tv/SDK/NDI_SDK/NDI%206%20Runtime.exe'], path.join(cache, 'NDI-Runtime.exe'), signedByNdi);
  fs.copyFileSync(got, path.join(redist, 'NDI-Runtime.exe'));
  console.log(`stage: NDI runtime installer -> ${path.relative(root, path.join(redist, 'NDI-Runtime.exe'))}`);
}

let files = 0, bytes = 0, links = 0;
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) { fs.rmSync(full, { recursive: true, force: true }); links++; }
    else if (entry.isDirectory()) walk(full);
    else { files++; bytes += fs.statSync(full).size; }
  }
})(server);
console.log(`stage: server -> ${path.relative(root, server)} (${files} files, ${(bytes / 1048576).toFixed(1)} MB${links ? ', ' + links + ' links removed' : ''})`);
