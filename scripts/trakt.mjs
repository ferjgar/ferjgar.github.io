// Fetches the shows watched on Trakt and writes them to _data/trakt.json,
// so Jekyll can render them at build time (see .github/workflows/trakt.yml).
//
// Output:
//   in_progress  latest shows not fully watched yet (newest first, TRAKT_LIMIT of them)
//   completed    every show with all its aired episodes watched (newest first)
//
// Required env vars:
//   TRAKT_CLIENT_ID  Client ID of a Trakt API app (https://trakt.tv/oauth/applications)
//   TRAKT_USERNAME   Trakt username (the profile must be public)
// Optional:
//   TRAKT_LIMIT      Number of in-progress shows to keep (default 5)
//   TRAKT_API_URL    API base URL (default https://api.trakt.tv)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  TRAKT_CLIENT_ID,
  TRAKT_USERNAME,
  TRAKT_LIMIT = '5',
  TRAKT_API_URL = 'https://api.trakt.tv',
} = process.env;

if (!TRAKT_CLIENT_ID || !TRAKT_USERNAME) {
  console.error('Missing TRAKT_CLIENT_ID or TRAKT_USERNAME');
  process.exit(1);
}

const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), '..', '_data', 'trakt.json');
const limit = Number(TRAKT_LIMIT);

// Every show the user has watched, with the episodes watched per season,
// the number of aired episodes (extended=full) and its images.
const url = new URL(`/users/${encodeURIComponent(TRAKT_USERNAME)}/watched/shows`, TRAKT_API_URL);
url.searchParams.set('extended', 'full,images');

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

const watched = await res.json();

// Trakt image paths come without protocol, e.g. "media.trakt.tv/shows/123/medium/fanart.webp"
const image = (path) => (path ? `https://${path.replace(/^https?:\/\//, '')}` : null);

const shows = watched
  .map(({ show, seasons = [], last_watched_at, reset_at }) => {
    // Count distinct regular episodes (no specials). If the progress was reset
    // to rewatch the show, only episodes watched after the reset count.
    const watchedEpisodes = seasons
      .filter((s) => s.number > 0)
      .flatMap((s) => s.episodes)
      .filter((e) => !reset_at || e.last_watched_at > reset_at).length;
    const aired = show.aired_episodes || 0;
    // Floor so a show is only 100% when every aired episode is watched.
    const percent = aired ? Math.min(100, Math.floor((watchedEpisodes / aired) * 100)) : 0;
    const images = show.images || {};
    return {
      title: show.title,
      year: show.year,
      url: `https://trakt.tv/shows/${show.ids.slug}`,
      image: image(images.fanart?.[0] || images.thumb?.[0] || images.banner?.[0]),
      watched_episodes: watchedEpisodes,
      aired_episodes: aired,
      percent,
      completed: aired > 0 && watchedEpisodes >= aired,
      last_watched_at,
    };
  })
  .sort((a, b) => b.last_watched_at.localeCompare(a.last_watched_at));

const data = {
  in_progress: shows.filter((s) => !s.completed).slice(0, limit),
  completed: shows.filter((s) => s.completed),
};

// Only rewrite the file when the shows change, so the workflow commits nothing otherwise.
let previous = null;
try {
  previous = JSON.parse(await readFile(OUTPUT, 'utf8'));
} catch {}

const same =
  previous &&
  JSON.stringify(previous.in_progress) === JSON.stringify(data.in_progress) &&
  JSON.stringify(previous.completed) === JSON.stringify(data.completed);

if (same) {
  console.log('No changes');
} else {
  await mkdir(dirname(OUTPUT), { recursive: true });
  await writeFile(
    OUTPUT,
    JSON.stringify({ updated_at: new Date().toISOString(), username: TRAKT_USERNAME, ...data }, null, 2) + '\n',
  );
  console.log(
    `Wrote ${data.in_progress.length} in-progress and ${data.completed.length} completed shows to _data/trakt.json`,
  );
}
