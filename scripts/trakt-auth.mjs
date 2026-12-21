// One-time Trakt sign in (OAuth device flow) for scripts/trakt.mjs.
//
//   node scripts/trakt-auth.mjs
//
// Shows a code to enter at trakt.tv/activate, waits for you to approve the app
// and saves the token to .trakt-token.json (gitignored). Then copy that file's
// content into the TRAKT_TOKEN secret of the GitHub repository.
//
// Needs TRAKT_CLIENT_ID (from .env or the environment). TRAKT_CLIENT_SECRET is
// optional: Trakt marks it as deprecated, but sends it if your app requires it.

import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN_FILE = join(ROOT, '.trakt-token.json');

try {
  process.loadEnvFile(join(ROOT, '.env'));
} catch {}

const { TRAKT_CLIENT_ID, TRAKT_CLIENT_SECRET, TRAKT_AUTH_URL = 'https://auth.trakt.tv' } = process.env;

if (!TRAKT_CLIENT_ID) {
  console.error('Missing TRAKT_CLIENT_ID');
  process.exit(1);
}

const post = (path, body) =>
  fetch(new URL(path, TRAKT_AUTH_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'ferjgar.rocks/1.0' },
    body: JSON.stringify(body),
  });

const codeRes = await post('/oauth/device/code', { client_id: TRAKT_CLIENT_ID });
if (!codeRes.ok) {
  console.error(`Could not start the sign in: ${codeRes.status} ${codeRes.statusText}`);
  process.exit(1);
}
const { device_code, user_code, verification_url, expires_in, interval } = await codeRes.json();

console.log(`\n  1. Open ${verification_url}`);
console.log(`  2. Enter the code: ${user_code}\n`);
console.log('Waiting for you to approve the app...');

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const deadline = Date.now() + expires_in * 1000;
let wait = interval;

while (Date.now() < deadline) {
  await sleep(wait);
  const res = await post('/oauth/device/token', {
    code: device_code,
    client_id: TRAKT_CLIENT_ID,
    ...(TRAKT_CLIENT_SECRET && { client_secret: TRAKT_CLIENT_SECRET }),
  });

  if (res.status === 200) {
    const t = await res.json();
    const token = {
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      expires_at: (t.created_at + t.expires_in) * 1000,
    };
    await writeFile(TOKEN_FILE, JSON.stringify(token) + '\n', { mode: 0o600 });
    console.log(`\nDone. Token saved to .trakt-token.json (valid until ${new Date(token.expires_at).toISOString()}).`);
    console.log('Copy it to the clipboard and paste it as the TRAKT_TOKEN secret on GitHub:');
    console.log('\n  pbcopy < .trakt-token.json\n');
    process.exit(0);
  }

  // 400: still pending. 429: polling too fast.
  if (res.status === 400) continue;
  if (res.status === 429) {
    wait += 1;
    continue;
  }

  const reasons = { 404: 'invalid code', 409: 'code already used', 410: 'code expired', 418: 'you denied the app' };
  console.error(`\nSign in failed: ${reasons[res.status] || `${res.status} ${res.statusText}`}. Run the script again.`);
  process.exit(1);
}

console.error('\nThe code expired before it was approved. Run the script again.');
process.exit(1);
