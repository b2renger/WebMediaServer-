// Starts the staged server with the staged Node runtime, the way the app does, and checks that it works:
// mediasoup loads and its worker starts, the pages and the QR codes are served, and "quit" stops it cleanly.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tauri = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri');
const node = fs.readdirSync(path.join(tauri, 'binaries')).find((f) => f.startsWith('node-'));
if (!node) { console.error('smoke: run scripts/stage.mjs first'); process.exit(1); }
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-smoke-')), port = 18080, base = `http://127.0.0.1:${port}`;
const env = { ...process.env, FS_DESKTOP: '1', DATA_DIR: data, PORT: String(port), OSC_PORT: '0' };
const child = spawn(path.join(tauri, 'binaries', node), ['server.js'], { cwd: path.join(tauri, 'server'), env, stdio: ['pipe', 'pipe', 'pipe'] });
let out = '';
const fail = (message) => { console.error(`smoke: FAILED: ${message}\n--- server output ---\n${out}`); child.kill(); process.exit(1); };
const timer = setTimeout(() => fail('timed out'), 60000);
const exited = new Promise((ok) => child.on('exit', ok));
child.on('error', (e) => fail(e.message));
child.stderr.on('data', (d) => { out += d; });
const ready = new Promise((ok) => child.stdout.on('data', (d) => { out += d; if (out.includes('FS_READY ' + port)) ok(); }));
let started = false;
await Promise.race([ready, exited.then((code) => { if (!started) fail(`the server stopped before it was ready (code ${code})`); })]);
started = true;

const expect = (condition, message) => { if (!condition) fail(message); };
expect(/Live sources: enabled/.test(out), 'mediasoup did not load or its worker did not start');
expect(/QR codes: enabled/.test(out), 'the qrcode module did not load');
const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
expect((await fetch(base + '/admin')).status === 200, 'the admin page is not served');
expect((await fetch(base + '/public/vendor/mediasoup-client.js')).status === 200, 'the WebRTC client bundle is not served');
expect((await post('/api/screens', { count: 2 })).status === 200, 'screens cannot be added');
const qr = await fetch(base + '/api/qr/1.svg');
expect(qr.status === 200 && (await qr.text()).includes('<svg'), 'QR codes are not produced');
const caps = await post('/api/rtc/caps', { cid: 'smoke' });
const codecs = caps.status === 200 ? ((await caps.json()).codecs || []).map((c) => c.mimeType) : [];
expect(codecs.some((m) => /h264/i.test(m)), `the mediasoup router did not answer with H.264 (status ${caps.status})`);

child.stdin.write('quit\n');
const code = await exited;
expect(code === 0, `"quit" ended the server with code ${code}`);
expect(fs.existsSync(path.join(data, 'state.json')), 'the state was not saved on the way out');
clearTimeout(timer);
fs.rmSync(data, { recursive: true, force: true });
console.log(`smoke: OK (${node}; mediasoup worker started, H.264 router, pages and QR codes served, clean stop)`);
