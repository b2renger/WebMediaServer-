// Prepares what the desktop app carries with it. Run it with the Node that should ship (version 22 or later):
//
//   desktop/src-tauri/binaries/node-<target>[.exe]   that Node runtime itself, started by the app as a "sidecar"
//   desktop/src-tauri/server/                         the server, its pages and its production dependencies
//
// The root "npm install" must have run first: it builds public/vendor/mediasoup-client.js.
import { execSync } from 'node:child_process';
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
for (const file of ['server.js', 'live.js', 'osc.js', 'LICENSE']) fs.copyFileSync(path.join(root, file), path.join(server, file));
fs.cpSync(path.join(root, 'public'), path.join(server, 'public'), { recursive: true });
if (!fs.existsSync(path.join(server, 'public', 'vendor', 'mediasoup-client.js'))) fail('public/vendor/mediasoup-client.js is missing: run "npm install" (or "npm run build") at the root of the repository first.');
fs.writeFileSync(path.join(server, 'package.json'), JSON.stringify({
  name: 'fragmented-screen-server', version: pkg.version, private: true, type: 'module', license: pkg.license,
  dependencies: { mediasoup: pkg.dependencies.mediasoup, qrcode: pkg.dependencies.qrcode },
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
