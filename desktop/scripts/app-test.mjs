// Launches the app that was just built and checks, from the outside, that it does its job:
// it starts the server it carries, the server answers with mediasoup loaded, the admin window opens
// and loads its page, and when the app disappears the server stops by itself. Takes a picture of the screen on the way (best effort).
//
//   node desktop/scripts/app-test.mjs [folder for the screen capture]
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const release = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri', 'target', 'release');
const exe = { darwin: path.join(release, 'bundle', 'macos', 'Fragmented Screen.app', 'Contents', 'MacOS', 'fragmented-screen'), win32: path.join(release, 'fragmented-screen.exe') }[process.platform];
if (!exe || !fs.existsSync(exe)) { console.error('app-test: no built app at ' + exe); process.exit(1); }
const shots = process.argv[2], port = 18090, base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listening = () => new Promise((ok) => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); ok(true); }); s.once('error', () => ok(false)); });

if (await listening()) { console.error(`app-test: port ${port} is already in use`); process.exit(1); }
const app = spawn(exe, [], { env: { ...process.env, FS_PORT: String(port) }, stdio: 'ignore' });
let gone = null;
app.on('exit', (code, signal) => { gone = `code ${code}, signal ${signal}`; });
const fail = (message) => { console.error('app-test: FAILED: ' + message); app.kill('SIGKILL'); process.exit(1); };

// 1. the app starts its server
let state = null;
for (let i = 0; i < 90 && !state; i++) {
  if (gone) fail(`the app stopped by itself (${gone})`);
  try { const r = await fetch(base + '/api/state'); if (r.ok) state = await r.json(); } catch { /* not yet */ }
  if (!state) await sleep(1000);
}
if (!state) fail('the server did not answer within 90 seconds');
if (!state.liveAvailable) fail('the server runs, but without mediasoup');
if (!state.qrAvailable) fail('the server runs, but without QR codes');
if ((await fetch(base + '/admin')).status !== 200) fail('the admin page is not served');
console.log(`app-test: the app started its server (mediasoup and QR codes available; ffmpeg ${state.tools && state.tools.ffmpeg ? 'found' : 'not found'} on this machine)`);

// 2. the admin window: the app opens it once the server is ready, and the page in it connects to the server
let admins = 0;
for (let i = 0; i < 60 && !admins; i++) {
  admins = (await (await fetch(base + '/api/state')).json()).admins || 0;
  if (!admins) await sleep(1000);
}
if (!admins) fail('the admin window did not open, or its page did not load, within 60 seconds');
console.log('app-test: the admin window opened and its page is connected to the server');

// 3. a picture of the screen, for a look at the real windows
if (shots) {
  await sleep(5000);
  fs.mkdirSync(shots, { recursive: true });
  const file = path.join(shots, `app-${process.platform}-${process.arch}.png`);
  const r = process.platform === 'darwin' ? spawnSync('screencapture', ['-x', file])
    : spawnSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left,$b.Top,0,0,$bmp.Size); $bmp.Save('${file.replace(/'/g, "''")}')`]);
  console.log(`app-test: screen capture ${fs.existsSync(file) ? 'saved' : 'not available (' + (r.error ? r.error.message : 'status ' + r.status) + ')'}`);
}

// 4. the app disappears without warning: its server must stop by itself, and free the port
app.kill('SIGKILL');
let stopped = false;
for (let i = 0; i < 40 && !stopped; i++) { await sleep(500); stopped = !(await listening()); }
if (!stopped) fail('the server was still running 20 seconds after the app was killed');
console.log('app-test: OK (the server stopped by itself when the app was killed)');
process.exit(0);
