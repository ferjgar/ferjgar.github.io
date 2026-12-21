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
//   TRAKT_LIMIT      Number of in-progress shows to keep (default 4, one row)
//   TRAKT_API_URL    API base URL (default https://api.trakt.tv)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Local runs read the settings from .env (gitignored); in GitHub Actions they
// come from the workflow env and there is no .env file.
try {
  process.loadEnvFile(join(ROOT, '.env'));
} catch {}

const {
  TRAKT_CLIENT_ID,
  TRAKT_USERNAME,
  TRAKT_LIMIT = '4',
  TRAKT_API_URL = 'https://api.trakt.tv',
} = process.env;

if (!TRAKT_CLIENT_ID || !TRAKT_USERNAME) {
  console.error('Missing TRAKT_CLIENT_ID or TRAKT_USERNAME');
  process.exit(1);
}

const OUTPUT = join(ROOT, '_data', 'trakt.json');
const limit = Number(TRAKT_LIMIT);

const headers = {
  'Content-Type': 'application/json',
  'trakt-api-version': '2',
  'trakt-api-key': TRAKT_CLIENT_ID,
  'User-Agent': 'ferjgar.rocks/1.0',
};

async function trakt(path, params = {}) {
  const url = new URL(path, TRAKT_API_URL);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`Trakt API error on ${url.pathname}: ${res.status} ${res.statusText}`);
  return res.json();
}

let previous = null;
try {
  previous = JSON.parse(await readFile(OUTPUT, 'utf8'));
} catch {}

const user = encodeURIComponent(TRAKT_USERNAME);

// Every show the user has watched: title, ids, aired episodes, last watched date.
// Without OAuth this endpoint does not include the watched episodes ("seasons").
const watched = await trakt(`/users/${user}/watched/shows`);

// Watched episodes per show, from the minimal variant of the same endpoint:
// { [showId]: { ["<seasonId>|<seasonNumber>"]: { [episodeId]: [watchedAt, ...] } } }
const episodesByShow = {};
for (let page = 1; ; page++) {
  const chunk = await trakt(`/users/${user}/watched/shows`, {
    extended: 'min',
    season_numbers: 'true',
    limit: '100',
    page: String(page),
  });
  Object.assign(episodesByShow, chunk);
  if (Object.keys(chunk).length < 100) break;
}

const shows = watched
  .map(({ show, last_watched_at, reset_at }) => {
    // Count distinct regular episodes (season 0 are specials). If the progress
    // was reset to rewatch the show, only episodes watched after the reset count.
    const seasons = Object.entries(episodesByShow[show.ids.trakt] || {});
    const watchedEpisodes = seasons
      .filter(([key]) => Number(key.split('|')[1]) > 0)
      .flatMap(([, episodes]) => Object.values(episodes))
      .filter((dates) => !reset_at || dates.some((d) => d > reset_at)).length;
    const aired = show.aired_episodes || 0;
    // Floor so a show is only 100% when every aired episode is watched.
    const percent = aired ? Math.min(100, Math.floor((watchedEpisodes / aired) * 100)) : 0;
    return {
      id: show.ids.trakt,
      title: show.title,
      year: show.year,
      url: `https://trakt.tv/shows/${show.ids.slug}`,
      image: null,
      watched_episodes: watchedEpisodes,
      aired_episodes: aired,
      percent,
      completed: aired > 0 && watchedEpisodes >= aired,
      last_watched_at,
    };
  })
  .sort((a, b) => b.last_watched_at.localeCompare(a.last_watched_at));

// Guard against an unexpected response shape: never publish everything at 0%.
if (shows.length && shows.every((s) => s.watched_episodes === 0)) {
  console.error('No watched episodes found in the Trakt response. Not writing the file.');
  console.error(JSON.stringify(episodesByShow).slice(0, 1500));
  process.exit(1);
}

const data = {
  in_progress: shows.filter((s) => !s.completed).slice(0, limit),
  completed: shows.filter((s) => s.completed),
};

// Spanish title and landscape image (fanart) for each displayed show. Reuse
// what is already in _data/trakt.json and only ask Trakt about new shows.
const known = new Map(
  [...(previous?.in_progress || []), ...(previous?.completed || [])]
    .filter((s) => s.id && s.original_title !== undefined)
    .map((s) => [s.id, s]),
);

// Trakt image paths come without protocol, e.g. "media.trakt.tv/shows/123/medium/fanart.webp"
const image = (path) => (path ? `https://${path.replace(/^https?:\/\//, '')}` : null);

// Prefer the title used in Spain, then any other Spanish one.
const spanishTitle = (translations) =>
  (translations.find((t) => t.country === 'es') || translations.find((t) => t.title))?.title || null;

const displayed = [...data.in_progress, ...data.completed];
const queue = [];
for (const s of displayed) {
  s.original_title = s.title;
  const cached = known.get(s.id);
  if (cached) {
    s.title = cached.title;
    s.image = cached.image;
  } else {
    queue.push(s);
  }
}

await Promise.all(
  Array.from({ length: 5 }, async () => {
    for (let s; (s = queue.shift()); ) {
      try {
        const { images = {} } = await trakt(`/shows/${s.id}`, { extended: 'images' });
        s.image = image(images.fanart?.[0] || images.thumb?.[0] || images.banner?.[0]);
      } catch (err) {
        console.warn(`No image for ${s.title}: ${err.message}`);
      }
      try {
        s.title = spanishTitle(await trakt(`/shows/${s.id}/translations/es`)) || s.original_title;
      } catch (err) {
        console.warn(`No Spanish title for ${s.title}: ${err.message}`);
      }
    }
  }),
);

// Only rewrite the file when the shows change, so the workflow commits nothing otherwise.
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
