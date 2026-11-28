// Writes desktop/tauri.ci.conf.json, merged over tauri.conf.json at build time ("tauri build --config tauri.ci.conf.json").
// With an update key (TAURI_SIGNING_PRIVATE_KEY and TAURI_UPDATER_PUBKEY), the build produces signed update files and the
// app can update itself from this repository's releases. Without one, the app is built without the updater.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tauri.ci.conf.json');
const secret = (process.env.TAURI_SIGNING_PRIVATE_KEY || '').trim(), pubkey = (process.env.TAURI_UPDATER_PUBKEY || '').trim();
const repository = process.env.GITHUB_REPOSITORY || 'b2renger/WebMediaServer-';
const conf = {};
if (secret && pubkey) {
  conf.bundle = { createUpdaterArtifacts: true };
  conf.plugins = { updater: { pubkey, endpoints: [`https://github.com/${repository}/releases/latest/download/latest.json`] } };
  console.log(`Updates: on. The app will look for new versions in the releases of ${repository}.`);
} else {
  const missing = [!secret && 'TAURI_SIGNING_PRIVATE_KEY', !pubkey && 'TAURI_UPDATER_PUBKEY'].filter(Boolean).join(' and ');
  console.log(`::warning title=Built without the updater::${missing} ${secret || pubkey ? 'is' : 'are'} not set in the repository secrets. The app will show its version and a link to the downloads page, but will not update itself. See DOCUMENTATION.md, "Desktop app".`);
}
fs.writeFileSync(out, JSON.stringify(conf, null, 2) + '\n');
