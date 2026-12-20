// Fetches the latest shows watched on Trakt and writes them to _data/trakt.json,
// so Jekyll can render them at build time (see .github/workflows/trakt.yml).
//
// Required env vars:
//   TRAKT_CLIENT_ID  Client ID of a Trakt API app (https://trakt.tv/oauth/applications)
//   TRAKT_USERNAME   Trakt username (the profile must be public)
// Optional:
//   TRAKT_LIMIT      Number of distinct shows to keep (default 8)
//   TRAKT_API_URL    API base URL (default https://api.trakt.tv)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  TRAKT_CLIENT_ID,
  TRAKT_USERNAME,
  TRAKT_LIMIT = '8',
  TRAKT_API_URL = 'https://api.trakt.tv',
} = process.env;

if (!TRAKT_CLIENT_ID || !TRAKT_USERNAME) {
  console.error('Missing TRAKT_CLIENT_ID or TRAKT_USERNAME');
  process.exit(1);
}

const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), '..', '_data', 'trakt.json');
const limit = Number(TRAKT_LIMIT);

const url = new URL(`/users/${encodeURIComponent(TRAKT_USERNAME)}/history/shows`, TRAKT_API_URL);
url.searchParams.set('limit', '100');
url.searchParams.set('extended', 'images');

const res = await fetch(url, {
  headers: {
    'Content-Type': 'application/json',
    'trakt-api-version': '2',
    'trakt-api-key': TRAKT_CLIENT_ID,
    'User-Agent': 'ferjgar.rocks/1.0',
  },
});

if (!res.ok) {
  console.error(`Trakt API error: ${res.status} ${res.statusText}`);
  process.exit(1);
}

const history = await res.json();

// Trakt image paths come without protocol, e.g. "media.trakt.tv/images/..."
const image = (path) => (path ? `https://${path.replace(/^https?:\/\//, '')}` : null);

// History is newest first: keep the latest episode of each show.
const shows = [];
const seen = new Set();
for (const { show, episode, watched_at } of history) {
  if (!show || seen.has(show.ids.trakt)) continue;
  seen.add(show.ids.trakt);
  shows.push({
    title: show.title,
    year: show.year,
    url: `https://trakt.tv/shows/${show.ids.slug}`,
    poster: image(show.images?.poster?.[0]),
    season: episode.season,
    episode: episode.number,
    episode_title: episode.title,
    watched_at,
  });
  if (shows.length >= limit) break;
}

// Only rewrite the file when the shows change, so the workflow commits nothing otherwise.
let previous = null;
try {
  previous = JSON.parse(await readFile(OUTPUT, 'utf8'));
} catch {}

if (previous && JSON.stringify(previous.shows) === JSON.stringify(shows)) {
  console.log('No changes');
} else {
  await mkdir(dirname(OUTPUT), { recursive: true });
  await writeFile(
    OUTPUT,
    JSON.stringify({ updated_at: new Date().toISOString(), username: TRAKT_USERNAME, shows }, null, 2) + '\n',
  );
  console.log(`Wrote ${shows.length} shows to _data/trakt.json`);
}
