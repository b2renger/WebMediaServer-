// Builds public/vendor/mediasoup-client.js: the WebRTC library loaded by the pages.
// Runs automatically after "npm install". A failure here does not prevent playing video files.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  const esbuild = await import('esbuild');
  await esbuild.build({
    stdin: { contents: "export * from 'mediasoup-client';", resolveDir: root },
    bundle: true, format: 'iife', globalName: 'mediasoupClient', platform: 'browser', target: 'es2019',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.DEBUG': 'undefined' },
    outfile: path.join(root, 'public', 'vendor', 'mediasoup-client.js'), logLevel: 'warning',
  });
  console.log('WebRTC client built: public/vendor/mediasoup-client.js');
} catch (e) {
  console.warn('WebRTC client not built (live sources will not work): ' + e.message);
  console.warn('Run "npm run build" again once the problem is fixed.');
}
