// Fetches the shows watched on Trakt and writes them to _data/trakt.json,
// so Jekyll can render them at build time (see .github/workflows/trakt.yml).
//
// Output:
//   in_progress  shows not fully watched yet with an episode watched in the last
//                TRAKT_RECENT_MONTHS, at least TRAKT_MIN of them (newest first)
//   completed    every show with all its aired episodes watched (newest first)
//
// Signed in with OAuth (run scripts/trakt-auth.mjs once) it reads your whole
// watched progress and leaves out the shows you dropped. Without a token it
// falls back to the public profile, which Trakt limits to the 25 latest shows.
//
// Env vars (from .env locally, from the workflow in GitHub Actions):
//   TRAKT_CLIENT_ID      Client ID of your Trakt API app (required)
//   TRAKT_USERNAME       Trakt username (required)
//   TRAKT_TOKEN          OAuth token as JSON, used when .trakt-token.json is missing
//   TRAKT_CLIENT_SECRET  Only if your app needs it to refresh the token
//   TRAKT_RECENT_MONTHS  In progress = watched in the last N months (default 6)
//   TRAKT_MIN            Show at least this many in progress, even if older (default 4)
//   TRAKT_LIMIT          Max in-progress shows to keep (default 0, no limit)
//
// The access token lasts 7 days and refresh tokens are single use. Only the
// GitHub Action refreshes it (when it has less than 2 days left), writes the new
// one to .trakt-token.json and the workflow saves it back to the TRAKT_TOKEN
// secret. Local runs never refresh, so they cannot invalidate that secret.

import { appendFile, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = join(ROOT, '_data', 'trakt.json');
const TOKEN_FILE = join(ROOT, '.trakt-token.json');

try {
  process.loadEnvFile(join(ROOT, '.env'));
} catch {}

const {
  TRAKT_CLIENT_ID,
  TRAKT_CLIENT_SECRET,
  TRAKT_USERNAME,
  TRAKT_TOKEN,
  TRAKT_RECENT_MONTHS = '6',
  TRAKT_MIN = '4',
  TRAKT_LIMIT = '0',
  TRAKT_REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob',
  TRAKT_API_URL = 'https://api.trakt.tv',
  TRAKT_AUTH_URL = 'https://auth.trakt.tv',
  GITHUB_ACTIONS,
  GITHUB_OUTPUT,
} = process.env;

if (!TRAKT_CLIENT_ID || !TRAKT_USERNAME) {
  console.error('Missing TRAKT_CLIENT_ID or TRAKT_USERNAME');
  process.exit(1);
}

const IN_ACTIONS = GITHUB_ACTIONS === 'true';
const limit = Number(TRAKT_LIMIT);
const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- OAuth token

const mask = (value) => IN_ACTIONS && value && console.log(`::add-mask::${value}`);

async function loadToken() {
  let raw = null;
  try {
    raw = await readFile(TOKEN_FILE, 'utf8');
  } catch {
    raw = TRAKT_TOKEN || null;
  }
  if (!raw) return null;
  try {
    const token = JSON.parse(raw);
    mask(token.access_token);
    mask(token.refresh_token);
    return token.access_token && token.refresh_token ? token : null;
  } catch {
    console.warn('The Trakt token is not valid JSON, ignoring it.');
    return null;
  }
}

async function refreshToken(token) {
  const res = await fetch(new URL('/oauth/token', TRAKT_AUTH_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'ferjgar.rocks/1.0' },
    body: JSON.stringify({
      refresh_token: token.refresh_token,
      client_id: TRAKT_CLIENT_ID,
      ...(TRAKT_CLIENT_SECRET && { client_secret: TRAKT_CLIENT_SECRET }),
      redirect_uri: TRAKT_REDIRECT_URI,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `Could not refresh the Trakt token (${res.status}): ${body.slice(0, 300)}\n` +
        'Sign in again with "node scripts/trakt-auth.mjs" and update the TRAKT_TOKEN secret.',
    );
  }
  const t = await res.json();
  const next = {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    expires_at: (t.created_at + t.expires_in) * 1000,
  };
  mask(next.access_token);
  mask(next.refresh_token);
  // Save it right away: the old refresh token no longer works.
  await writeFile(TOKEN_FILE, JSON.stringify(next) + '\n', { mode: 0o600 });
  if (GITHUB_OUTPUT) await appendFile(GITHUB_OUTPUT, 'token_refreshed=true\n');
  console.log(`Trakt token refreshed, valid until ${new Date(next.expires_at).toISOString()}`);
  return next;
}

let token = await loadToken();
if (token && IN_ACTIONS && token.expires_at - Date.now() < 2 * DAY) {
  token = await refreshToken(token);
}
if (token && !IN_ACTIONS && token.expires_at <= Date.now()) {
  console.warn('The local Trakt token has expired: using the public profile (25 latest shows).');
  token = null;
}

// ------------------------------------------------------------------- Trakt API

class HttpError extends Error {
  constructor(url, res) {
    super(`Trakt API error on ${url.pathname}: ${res.status} ${res.statusText}`);
    this.status = res.status;
  }
}

async function request(path, params = {}, { auth = false } = {}) {
  const url = new URL(path, TRAKT_API_URL);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      'trakt-api-version': '2',
      'trakt-api-key': TRAKT_CLIENT_ID,
      'User-Agent': 'ferjgar.rocks/1.0',
      ...(auth && { Authorization: `Bearer ${token.access_token}` }),
    },
  });
  if (!res.ok) throw new HttpError(url, res);
  return { data: await res.json(), headers: res.headers };
}

const trakt = async (path, params, options) => (await request(path, params, options)).data;

// Every page of a paginated endpoint.
async function traktAll(path, params = {}, options) {
  const items = [];
  for (let page = 1; ; page++) {
    const { data, headers } = await request(path, { ...params, limit: '250', page: String(page) }, options);
    items.push(...data);
    const pages = Number(headers.get('x-pagination-page-count'));
    if (pages ? page >= pages : data.length < 250) return items;
  }
}

// Trakt image paths come without protocol, e.g. "media.trakt.tv/shows/123/medium/fanart.webp"
const image = (path) => (path ? `https://${path.replace(/^https?:\/\//, '')}` : null);
const landscape = (images = {}) => image(images.fanart?.[0] || images.thumb?.[0] || images.banner?.[0]);

// ------------------------------------------------------------- Watched shows
// Both sources return [{ id, title, year, slug, image, watched, aired, last_watched_at }]

// Signed in: the user's own progress, with images, minus the shows dropped.
async function showsFromProgress() {
  // Without specials=false the counts include season 0 (specials), so a show
  // you finished would never reach 100%.
  const progress = await traktAll(
    '/sync/progress/watched',
    { extended: 'images', specials: 'false', count_specials: 'false' },
    { auth: true },
  );
  let dropped = new Set();
  try {
    const hidden = await traktAll('/users/hidden/dropped', {}, { auth: true });
    dropped = new Set(hidden.map((h) => h.show?.ids?.trakt));
  } catch (err) {
    console.warn(`Could not read the dropped shows: ${err.message}`);
  }
  return progress
    .filter(({ show }) => !dropped.has(show.ids.trakt))
    .map(({ show, progress: p }) => ({
      id: show.ids.trakt,
      title: show.title,
      year: show.year,
      slug: show.ids.slug,
      image: landscape(show.images),
      watched: p.completed || 0,
      aired: p.aired || 0,
      last_watched_at: p.last_watched_at || '',
    }));
}

// Public profile: Trakt only shows the 25 latest shows to visitors.
async function showsFromProfile() {
  const user = encodeURIComponent(TRAKT_USERNAME);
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

  return watched.map(({ show, last_watched_at, reset_at }) => ({
    id: show.ids.trakt,
    title: show.title,
    year: show.year,
    slug: show.ids.slug,
    image: null,
    // Distinct regular episodes (season 0 are specials). If the progress was
    // reset to rewatch the show, only episodes watched after the reset count.
    watched: Object.entries(episodesByShow[show.ids.trakt] || {})
      .filter(([key]) => Number(key.split('|')[1]) > 0)
      .flatMap(([, episodes]) => Object.values(episodes))
      .filter((dates) => !reset_at || dates.some((d) => d > reset_at)).length,
    aired: show.aired_episodes || 0,
    last_watched_at: last_watched_at || '',
  }));
}

let source;
if (token) {
  try {
    source = await showsFromProgress();
    console.log(`Signed in: ${source.length} shows in your watched progress`);
  } catch (err) {
    if (err.status !== 401) throw err;
    if (IN_ACTIONS) {
      token = await refreshToken(token);
      source = await showsFromProgress();
    } else {
      console.warn('The local Trakt token was rejected: using the public profile (25 latest shows).');
    }
  }
}
if (!source) {
  source = await showsFromProfile();
  console.log(`Public profile: ${source.length} shows (Trakt limits visitors to the latest 25)`);
}

// --------------------------------------------------------------------- Output

const shows = source
  .map((s) => ({
    id: s.id,
    title: s.title,
    year: s.year,
    url: `https://app.trakt.tv/shows/${s.slug}`,
    image: s.image,
    watched_episodes: s.watched,
    aired_episodes: s.aired,
    // Floor so a show is only 100% when every aired episode is watched.
    percent: s.aired ? Math.min(100, Math.floor((s.watched / s.aired) * 100)) : 0,
    completed: s.aired > 0 && s.watched >= s.aired,
    last_watched_at: s.last_watched_at,
  }))
  .sort((a, b) => b.last_watched_at.localeCompare(a.last_watched_at));

// Guard against an unexpected response shape: never publish everything at 0%.
if (shows.length && shows.every((s) => s.watched_episodes === 0)) {
  console.error('No watched episodes found in the Trakt response. Not writing the file.');
  process.exit(1);
}

// Started means at least one regular episode watched: Trakt also lists shows
// where you only watched specials, with 0 episodes and no date. Of those, keep
// the ones watched in the last months; if there are too few, the latest ones.
function inProgress() {
  const started = shows.filter((s) => !s.completed && s.watched_episodes > 0);
  const since = new Date();
  since.setMonth(since.getMonth() - Number(TRAKT_RECENT_MONTHS));
  const recent = started.filter((s) => s.last_watched_at >= since.toISOString());
  const list = recent.length >= Number(TRAKT_MIN) ? recent : started.slice(0, Number(TRAKT_MIN));
  return list.slice(0, limit || undefined);
}

const data = {
  in_progress: inProgress(),
  completed: shows.filter((s) => s.completed),
};

let previous = null;
try {
  previous = JSON.parse(await readFile(OUTPUT, 'utf8'));
} catch {}

// Spanish title and landscape image for each displayed show. Reuse what is
// already in _data/trakt.json and only ask Trakt about new shows.
const known = new Map(
  [...(previous?.in_progress || []), ...(previous?.completed || [])]
    .filter((s) => s.id && s.original_title !== undefined)
    .map((s) => [s.id, s]),
);

// Prefer the title used in Spain, then any other Spanish one.
const spanishTitle = (translations) =>
  (translations.find((t) => t.country === 'es') || translations.find((t) => t.title))?.title || null;

const queue = [];
for (const s of [...data.in_progress, ...data.completed]) {
  s.original_title = s.title;
  const cached = known.get(s.id);
  if (cached) {
    s.title = cached.title;
    s.image = s.image || cached.image;
  }
  if (!cached || !s.image) queue.push({ show: s, title: !cached, image: !s.image });
}

await Promise.all(
  Array.from({ length: 5 }, async () => {
    for (let job; (job = queue.shift()); ) {
      const s = job.show;
      if (job.image) {
        try {
          s.image = landscape((await trakt(`/shows/${s.id}`, { extended: 'images' })).images);
        } catch (err) {
          console.warn(`No image for ${s.title}: ${err.message}`);
        }
      }
      if (job.title) {
        try {
          s.title = spanishTitle(await trakt(`/shows/${s.id}/translations/es`)) || s.original_title;
        } catch (err) {
          console.warn(`No Spanish title for ${s.title}: ${err.message}`);
        }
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
