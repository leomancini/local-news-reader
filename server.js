import dotenv from 'dotenv';
dotenv.config({ override: true });
import express from 'express';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.static(join(__dirname, 'public')));
app.use(express.json({ limit: '5mb' }));
const port = 3126;

function slugToQuery(slug) {
  return slug.replace(/-/g, ' ');
}

// ── Wikipedia og:image cache (permanent, neighborhood images don't change) ──
const wikiImageCache = new Map();

async function fetchWikiImage(slug) {
  const displayName = slug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  if (wikiImageCache.has(displayName)) return wikiImageCache.get(displayName);

  for (const query of [`${displayName}, Queens`, displayName]) {
    try {
      const resp = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query)}`);
      if (!resp.ok) continue;
      const data = await resp.json();
      const url = data.originalimage?.source || data.thumbnail?.source || '';
      if (url) {
        wikiImageCache.set(displayName, url);
        return url;
      }
    } catch { /* try next */ }
  }
  wikiImageCache.set(displayName, '');
  return '';
}

// ── Source caching (5 min TTL) ──
const SOURCE_TTL = 5 * 60 * 1000;
const sourceCache = new Map();

function getCached(key) {
  const c = sourceCache.get(key);
  if (c && Date.now() - c.ts < SOURCE_TTL) return c.data;
  return null;
}
function setCache(key, data) {
  sourceCache.set(key, { data, ts: Date.now() });
}

// ── Geocode caching (persistent to disk) ──
const GEOCODE_CACHE_FILE = new URL('geocode-cache.json', import.meta.url).pathname;
const resolvedCache = new Map(); // address|neighborhood → { result, ts }
const NULL_TTL = 24 * 60 * 60 * 1000; // retry failed lookups after 24h
let cacheDirty = false;

try {
  if (existsSync(GEOCODE_CACHE_FILE)) {
    const data = JSON.parse(readFileSync(GEOCODE_CACHE_FILE, 'utf8'));
    let migrated = 0;
    for (const [k, v] of Object.entries(data)) {
      // Migrate old format (bare value) → new format ({ result, ts })
      if (v === null || (v && v.lat !== undefined && v.ts === undefined)) {
        resolvedCache.set(k, { result: v, ts: Date.now() });
        migrated++;
      } else {
        resolvedCache.set(k, v);
      }
    }
    if (migrated > 0) cacheDirty = true;
    console.log(`Loaded ${resolvedCache.size} cached geocode results${migrated ? ` (migrated ${migrated})` : ''}`);
  }
} catch { /* start fresh */ }

function saveResolvedCache() {
  if (!cacheDirty) return;
  try {
    writeFileSync(GEOCODE_CACHE_FILE, JSON.stringify(Object.fromEntries(resolvedCache)));
    cacheDirty = false;
  } catch { /* ignore */ }
}

// ── Translation caching (persistent to disk) ──
// Scraped titles/excerpts are translated into the reader's phone language on
// demand (only when a client asks for a non-English feed) and cached by
// (language, source text) so each string is sent to Claude at most once. The
// feed itself is never cached here, so new posts always show up; they just get
// translated the first time someone requests them.
const TRANSLATION_CACHE_FILE = new URL('translation-cache.json', import.meta.url).pathname;
const TRANSLATION_CACHE_MAX = 10_000; // entries; oldest evicted first
const translationCache = new Map(); // `${lang}\n${text}` → translated text
let translationDirty = false;

try {
  if (existsSync(TRANSLATION_CACHE_FILE)) {
    const data = JSON.parse(readFileSync(TRANSLATION_CACHE_FILE, 'utf8'));
    for (const [k, v] of Object.entries(data)) {
      if (typeof v === 'string') translationCache.set(k, v);
    }
    console.log(`Loaded ${translationCache.size} cached translations`);
  }
} catch { /* start fresh */ }

function saveTranslationCache() {
  if (!translationDirty) return;
  try {
    writeFileSync(TRANSLATION_CACHE_FILE, JSON.stringify(Object.fromEntries(translationCache)));
    translationDirty = false;
  } catch { /* ignore */ }
}

function saveCaches() {
  saveResolvedCache();
  saveTranslationCache();
}

setInterval(saveCaches, 30_000);
process.on('SIGTERM', saveCaches);
process.on('SIGINT', () => { saveCaches(); process.exit(); });

// ── Address extraction ──
const STREET_SUFFIX = '(?:Street|St\\.?|Avenue|Ave\\.?|Boulevard|Blvd\\.?|Place|Pl\\.?|Road|Rd\\.?|Drive|Dr\\.?|Way|Court|Ct\\.?|Lane|Ln\\.?|Plaza|Broadway|Parkway|Pkwy\\.?)';
const STREET_SUFFIXES = new RegExp(STREET_SUFFIX + '(?:\\s|,|$)', 'i');
const INTERSECTION_RE = new RegExp('(\\d+\\w*\\s+' + STREET_SUFFIX + ')\\s+(?:and|&|at)\\s+(\\d+\\w*\\s+' + STREET_SUFFIX + ')', 'i');
const INTERSECTION_RE2 = new RegExp('([A-Z][a-z]+)\\s+(?:and|&)\\s+(\\d+\\w*\\s+' + STREET_SUFFIX + ')', 'i');

// Words that should never appear between a house number and a street suffix
const NON_STREET_WORD = /\b(?:for|the|an?|allegedly|reportedly|apparently|about|with|from|into|onto|over|under|just|only|also|even|still|that|this|were?|was|has|had|have|been|being|after|before|during|while)\b/i;

// Standalone street name with no house number, e.g. "Vernon Boulevard",
// "Northern Boulevard", "5th Avenue". Name tokens are title-cased words or
// ordinals so this doesn't match arbitrary prose; a street suffix is required.
const STREET_NAME_TOKEN = '(?:\\d+(?:st|nd|rd|th)?|[A-Z][a-zA-Z]+)';
const STANDALONE_STREET_RE = new RegExp(STREET_NAME_TOKEN + '(?:\\s+' + STREET_NAME_TOKEN + '){0,2}\\s+' + STREET_SUFFIX);

function extractAddress(text) {
  if (!text) return '';
  const ix = INTERSECTION_RE.exec(text);
  if (ix) return (ix[1] + ' and ' + ix[2]).trim();
  const ix2 = INTERSECTION_RE2.exec(text);
  if (ix2) return (ix2[1] + ' and ' + ix2[2]).trim();
  const suffixMatch = STREET_SUFFIXES.exec(text);
  if (!suffixMatch) return '';
  const before = text.substring(0, suffixMatch.index + suffixMatch[0].length);
  const m = before.match(new RegExp('(\\d+[-–]?\\d*\\s+(?:[NSEW]\\.\\s+)?(?:[\\w]+\\s+){0,4}' + STREET_SUFFIX + ')', 'i'));
  if (m) {
    // Reject if the "street name" part contains common non-street words
    const addr = m[1].trim();
    const namePart = addr.replace(/^\d+[-–]?\d*\s+/, '').replace(new RegExp(STREET_SUFFIX + '$', 'i'), '').trim();
    if (namePart && NON_STREET_WORD.test(namePart)) return '';
    return addr;
  }
  // No house number — fall back to a standalone street name (e.g. "Vernon
  // Boulevard") so it still gets geocoded, qualified to the neighborhood.
  const sm = STANDALONE_STREET_RE.exec(text);
  if (sm) {
    const addr = sm[0].trim();
    const namePart = addr.replace(new RegExp('\\s+' + STREET_SUFFIX + '$'), '').trim();
    if (namePart && NON_STREET_WORD.test(namePart)) return '';
    return addr;
  }
  return '';
}

// ── Geocoding ──
// Regular addresses → NYC GeoSearch (free, no API key)
// Intersections → Claude Sonnet (LLM knows NYC geography), with GeoSearch fallback
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';

// ── Basemap tiles ──
// CARTO basemaps now require an API key. Anonymous requests still return 200
// with a real-looking tile, but every one is stamped "API KEY REQUIRED", so a
// missing key shows up as watermarked maps rather than as a load failure.
// Free key: https://carto.com/basemaps/apikey
const CARTO_API_KEY = process.env.CARTO_API_KEY || '';
if (!CARTO_API_KEY) {
  console.warn('CARTO_API_KEY is not set - basemap tiles will be watermarked. Get a free key at https://carto.com/basemaps/apikey');
}

// The whole app covers Queens neighborhoods, so qualify every geocode query
// with the borough/area context. This keeps ambiguous street names resolving
// to the right neighborhood instead of a same-named street elsewhere.
const AREA_CONTEXT = 'Queens, NY';

function qualifyQuery(address, neighborhood) {
  const parts = [address];
  if (neighborhood) parts.push(neighborhood);
  parts.push(AREA_CONTEXT);
  return parts.join(', ');
}

async function geocodeAddress(address, neighborhood) {
  const searchText = qualifyQuery(address, neighborhood);
  try {
    const resp = await fetch(`https://geosearch.planninglabs.nyc/v2/search?text=${encodeURIComponent(searchText)}&size=1`);
    const data = await resp.json();
    const feature = data.features?.[0];
    return feature
      ? { lat: feature.geometry.coordinates[1], lng: feature.geometry.coordinates[0] }
      : null;
  } catch { return null; }
}

async function geocodeIntersection(address, neighborhood) {
  if (!ANTHROPIC_API_KEY) return null;
  const location = neighborhood
    ? `${address} in ${neighborhood}, ${AREA_CONTEXT}`
    : `${address}, ${AREA_CONTEXT}`;
  try {
    // Ask LLM for a real nearby address, then geocode it precisely
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        // Haiku 5.5 guesses addresses much less accurately (often 400m+ off).
        model: 'claude-sonnet-5-6',
        max_tokens: 4000,
        output_config: {
          effort: 'low',
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              properties: {
                address: { type: 'string', description: 'For example: 37-11 35th Ave, Astoria, NY 11101' },
              },
              required: ['address'],
              additionalProperties: false,
            },
          },
        },
        messages: [{
          role: 'user',
          content: `Estimate a street address at or very near the intersection of ${location}. It's only used to place an approximate map pin, so your best guess is fine. Always give one full address, with house number, street, neighborhood, state and ZIP code.`,
        }],
      }),
    });
    const data = await resp.json();
    if (data.stop_reason !== 'end_turn') return null;
    const nearbyAddr = JSON.parse(data.content.find((b) => b.type === 'text').text).address?.trim();
    if (!nearbyAddr) return null;
    // Geocode the LLM-suggested address with NYC GeoSearch for precision
    return await geocodeAddress(nearbyAddr, '');
  } catch { return null; }
}

const inflight = new Map(); // dedup concurrent geocode requests

async function resolveGeocode(address, neighborhood) {
  if (!address) return null;
  const rkey = `${address}|${neighborhood}`;

  // Check cache (with TTL for null results)
  const cached = resolvedCache.get(rkey);
  if (cached) {
    if (cached.result !== null) return cached.result;           // positive hit — never expires
    if (Date.now() - cached.ts < NULL_TTL) return null;        // negative hit — still fresh
    // else: negative hit expired, fall through to re-geocode
  }

  // Dedup: if another request is already geocoding this address, wait for it
  if (inflight.has(rkey)) return inflight.get(rkey);

  const promise = (async () => {
    const isIntersection = /\band\b/i.test(address);
    let result = isIntersection
      ? await geocodeIntersection(address, neighborhood)
      : await geocodeAddress(address, neighborhood);
    // If the intersection (LLM) geocoder fails or is unavailable, fall back to
    // the regular GeoSearch geocoder with the neighborhood-qualified query so
    // the map still resolves instead of disappearing.
    if (!result && isIntersection) {
      result = await geocodeAddress(address, neighborhood);
    }

    resolvedCache.set(rkey, { result, ts: Date.now() });
    cacheDirty = true;
    inflight.delete(rkey);
    return result;
  })();

  inflight.set(rkey, promise);
  return promise;
}

function getCachedGeocode(address, neighborhood) {
  if (!address) return null;
  const rkey = `${address}|${neighborhood}`;
  const cached = resolvedCache.get(rkey);
  if (!cached) return undefined;                                // never looked up
  if (cached.result !== null) return cached.result;             // positive hit
  if (Date.now() - cached.ts < NULL_TTL) return null;          // negative hit, still fresh
  return undefined;                                             // negative hit expired — treat as uncached
}

// ── Translation (Claude) ──
// The client sends navigator.language (e.g. "es-MX", "zh-Hans-CN"). English
// feeds are served untouched; anything else gets title + excerpt translated.
const TRANSLATION_MODEL = process.env.TRANSLATION_MODEL || 'claude-opus-5-6';
const TRANSLATION_CHUNK = 40;         // strings per Claude request
const TRANSLATION_TIMEOUT = 45_000;   // ms per Claude request
const translationInflight = new Map(); // cache key → Promise<string>

// Turn a raw lang/Accept-Language value into a canonical BCP 47 tag, or ''.
function normalizeLang(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const tag = raw.split(',')[0].split(';')[0].trim();
  if (!/^[a-z]{2,3}(-[a-z0-9]{1,8})*$/i.test(tag)) return '';
  try { return Intl.getCanonicalLocales(tag)[0] || ''; } catch { return ''; }
}

function needsTranslation(lang) {
  return !!lang && !/^en(-|$)/i.test(lang);
}

function languageLabel(lang) {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(lang);
    return name && name !== lang ? `${name} (${lang})` : lang;
  } catch { return lang; }
}

function translationKey(lang, text) {
  return `${lang}\n${text}`;
}

function rememberTranslation(lang, text, translated) {
  const key = translationKey(lang, text);
  if (translationCache.size >= TRANSLATION_CACHE_MAX && !translationCache.has(key)) {
    translationCache.delete(translationCache.keys().next().value);
  }
  translationCache.set(key, translated);
  translationDirty = true;
}

// One Claude call: translate `strings` (≤ TRANSLATION_CHUNK) into `lang`.
// Returns an array the same length as `strings`, or throws.
async function translateChunk(strings, lang) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(TRANSLATION_TIMEOUT),
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
    },
    body: JSON.stringify({
      model: TRANSLATION_MODEL,
      max_tokens: 8000,
      fallbacks: 'default',
      output_config: {
        effort: 'low',
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: {
              translations: { type: 'array', items: { type: 'string' } },
            },
            required: ['translations'],
            additionalProperties: false,
          },
        },
      },
      system: `You translate short local-news headlines and excerpts from English into ${languageLabel(lang)} for readers in Queens, New York.
Translate each input string faithfully, keeping the same meaning, tone, and length; do not add, drop, summarize, or editorialize.
Keep proper nouns as they are: street and place names, neighborhood names, business and organization names, people's names, and acronyms like NYPD, MTA, or DOB.
Preserve punctuation such as a trailing ellipsis (…) that marks a cut-off excerpt.
Return exactly one translation per input, in the same order as the inputs.`,
      messages: [{
        role: 'user',
        content: `Translate these ${strings.length} strings. Input is a JSON array; reply with a JSON object whose "translations" array has one entry per input, in order.\n\n${JSON.stringify(strings)}`,
      }],
    }),
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${data.error?.message || JSON.stringify(data).slice(0, 200)}`);
  }
  if (data.stop_reason === 'refusal') {
    throw new Error(`refused (${data.stop_details?.category || 'unknown'})`);
  }
  if (data.stop_reason !== 'end_turn') throw new Error(`stopped early (${data.stop_reason})`);
  const text = data.content?.find(b => b.type === 'text')?.text;
  if (!text) throw new Error('no text block in response');
  const out = JSON.parse(text).translations;
  if (!Array.isArray(out) || out.length !== strings.length || out.some(s => typeof s !== 'string')) {
    throw new Error(`expected ${strings.length} translations, got ${Array.isArray(out) ? out.length : typeof out}`);
  }
  return out;
}

// Translate many strings, serving cached ones, deduping concurrent requests
// for the same string, and batching the rest into a few Claude calls. Any
// string that can't be translated falls back to its original text and is not
// cached, so it's retried on the next request. Returns Map<original, translated>.
async function translateStrings(strings, lang) {
  const result = new Map();
  const waiting = [];   // [text, promise] for strings another request is already translating
  const todo = [];      // strings this request has to send to Claude
  const seen = new Set();

  for (const text of strings) {
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const key = translationKey(lang, text);
    const cached = translationCache.get(key);
    if (cached !== undefined) { result.set(text, cached); continue; }
    const pending = translationInflight.get(key);
    if (pending) { waiting.push([text, pending]); continue; }
    todo.push(text);
  }

  const chunks = [];
  for (let i = 0; i < todo.length; i += TRANSLATION_CHUNK) chunks.push(todo.slice(i, i + TRANSLATION_CHUNK));

  const chunkPromises = chunks.map(chunk => {
    const p = translateChunk(chunk, lang).then(out => {
      chunk.forEach((text, i) => rememberTranslation(lang, text, out[i]));
      return new Map(chunk.map((text, i) => [text, out[i]]));
    });
    for (const text of chunk) {
      const key = translationKey(lang, text);
      // Never rejects: a failed chunk hands waiters the original text, so an
      // unobserved failure can't become an unhandled rejection.
      translationInflight.set(key, p.then(m => m.get(text), () => text).finally(() => translationInflight.delete(key)));
    }
    return p.then(
      m => { for (const [text, t] of m) result.set(text, t); },
      err => {
        console.error(`[translate] ${lang} chunk of ${chunk.length} failed:`, err.message);
        for (const text of chunk) result.set(text, text);
      },
    );
  });

  await Promise.all([
    ...chunkPromises,
    ...waiting.map(([text, p]) => p.then(t => result.set(text, t))),
  ]);

  if (chunks.length > 0) saveTranslationCache();
  return result;
}

// Translate feed items in place. Originals are kept on `titleOriginal` /
// `excerptOriginal` so the client can still keyword-filter on English text.
async function translateItems(items, lang) {
  if (!ANTHROPIC_API_KEY || items.length === 0) return items;
  const strings = [];
  for (const item of items) {
    if (item.title) strings.push(item.title);
    if (item.excerpt) strings.push(item.excerpt);
  }
  const map = await translateStrings(strings, lang);
  for (const item of items) {
    item.titleOriginal = item.title;
    item.excerptOriginal = item.excerpt;
    item.title = map.get(item.title) ?? item.title;
    item.excerpt = map.get(item.excerpt) ?? item.excerpt;
    item.lang = lang;
  }
  return items;
}

// ── HTML helpers ──
const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', lsquo: '\u2018', rsquo: '\u2019',
  ldquo: '\u201C', rdquo: '\u201D', hellip: '…', bull: '•',
  copy: '©', reg: '®', trade: '™', '#39': "'",
};

// Reddit content can arrive double-encoded (&amp;#39;), so decode
// repeatedly until the string stops changing.
function decodeHtmlEntities(str) {
  for (let i = 0; i < 3; i++) {
    const prev = str;
    str = str
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
      .replace(/&([a-z#0-9]+);/gi, (m, name) => NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()] ?? m);
    if (str === prev) break;
  }
  return str;
}

function upgradeQnsImage(url) {
  try {
    const u = new URL(url);
    u.searchParams.set('w', '900');
    u.searchParams.set('quality', '80');
    u.searchParams.delete('resize');
    return u.toString();
  } catch { return url; }
}

function upgradeYimbyImage(url) {
  return url.replace(/-\d+x\d+(\.\w+)$/, '$1');
}

// ── Source fetchers (with caching) ──
// Shape a raw ingested post into the feed item format used by the frontend.
function shapeRedditPost(p, slug) {
  const title = decodeHtmlEntities(p.title || '');
  const link = p.permalink ? `https://www.reddit.com${p.permalink}` : (p.url || '');
  const created = Math.floor(p.created_utc || 0);
  const flair = p.flair || '';

  let image = decodeHtmlEntities(p.image || '');
  if (!image && /\.(jpe?g|png|gif|webp)$/i.test(p.url || '')) image = p.url;
  if (image && image.includes('preview.redd.it') && !image.includes('external-preview')) {
    const path = image.split('?')[0].replace('https://preview.redd.it/', '');
    image = 'https://i.redd.it/' + path;
  }

  const excerpt = (p.selftext || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const address = extractAddress(title) || extractAddress(excerpt);
  return { title, url: link, created, image, excerpt, source: 'reddit', flair, address };
}

// Reddit only enables one neighborhood. Reddit shut down its RSS feeds
// (Nov 2026) and blocks server-side reads of its JSON listings, so posts come
// from the first of these that works:
//
//   1. The Devvit sync app in devvit/, which runs on Reddit's Developer
//      Platform, reads the subreddit every 15 minutes and POSTs the posts to
//      /ingest/reddit below. Batches are kept in reddit-ingest.json and used
//      while they are fresh. This is the sanctioned route and the one to prefer.
//   2. Reddit's official Data API, when REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET
//      are set (a "script" app from https://www.reddit.com/prefs/apps). Reddit
//      gates new API apps per account, so this may not be available.
//   3. Arctic Shift, a third-party Reddit archive. It mirrors new posts within
//      minutes when healthy, but it is one person's project and has gone quiet
//      for days at a time (Dec 2026).
//   4. The last ingested batch, however old, if everything else failed.
//
// Either way we refresh at most once per hour (or when a new batch is
// ingested) and cache in memory; failures back off a full hour and keep
// serving the last good set. Other neighborhoods get no Reddit content (and
// their Reddit tab is hidden in the frontend).
const REDDIT_ENABLED_SLUG = 'long-island-city';
const REDDIT_TTL = 60 * 60 * 1000; // 1 hour
// Shared secret the Devvit app sends in the X-Ingest-Secret header.
const INGEST_SECRET = process.env.INGEST_SECRET || '';
const REDDIT_STORE_FILE = new URL('reddit-ingest.json', import.meta.url).pathname;
// An ingested batch counts as fresh for this long. The Devvit app posts every
// 15 minutes, so anything older means it has stopped and we should fall back.
const REDDIT_INGEST_FRESH = 3 * 60 * 60 * 1000;
const REDDIT_INGEST_MAX_POSTS = 100; // per subreddit per batch
const REDDIT_CLIENT_ID = process.env.REDDIT_CLIENT_ID || '';
const REDDIT_CLIENT_SECRET = process.env.REDDIT_CLIENT_SECRET || '';
// Reddit asks API clients for a descriptive, unique User-Agent.
const REDDIT_USER_AGENT = process.env.REDDIT_USER_AGENT || 'web:local-news-reader:1.0 (local Queens news reader)';
const REDDIT_TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const REDDIT_API_URL = 'https://oauth.reddit.com';
const ARCTIC_SHIFT_URL = 'https://arctic-shift.photon-reddit.com/api/posts/search';
// Warn when the newest post we got is older than this: the source is probably
// stuck, which is otherwise invisible because stale data still looks fine.
const REDDIT_STALE_AFTER = 2 * 24 * 60 * 60; // seconds
let redditCache = { ts: 0, items: [] };
let redditInflight = null;
let redditToken = { value: '', expiresAt: 0 };
const redditStore = new Map(); // subreddit (lowercase) → { posts: [raw], ts }

try {
  if (existsSync(REDDIT_STORE_FILE)) {
    const data = JSON.parse(readFileSync(REDDIT_STORE_FILE, 'utf8'));
    for (const [sub, entry] of Object.entries(data)) {
      if (entry && Array.isArray(entry.posts)) redditStore.set(sub, { posts: entry.posts, ts: Number(entry.ts) || 0 });
    }
    if (redditStore.size) console.log(`Loaded ingested Reddit posts for ${[...redditStore.keys()].map(s => `r/${s}`).join(', ')}`);
  }
} catch { /* start fresh */ }

function saveRedditStore() {
  try {
    writeFileSync(REDDIT_STORE_FILE, JSON.stringify(Object.fromEntries(redditStore)));
  } catch (e) {
    console.error(`[reddit] could not save ${REDDIT_STORE_FILE}: ${e.message}`);
  }
}

if (!INGEST_SECRET) {
  console.warn('INGEST_SECRET is not set - the Devvit sync app cannot deliver Reddit posts (see devvit/README.md)');
}
if (!REDDIT_CLIENT_ID || !REDDIT_CLIENT_SECRET) {
  console.warn('REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET are not set - without ingested posts, Reddit posts will come from the Arctic Shift archive only');
}

// Pick the best image off a raw Reddit post object: an image the Devvit app
// already resolved, the link preview, the first gallery image, or nothing.
// (Direct image links are handled by shapeRedditPost from p.url.)
function redditPostImage(p) {
  if (typeof p.image === 'string' && p.image) return p.image;
  const preview = p.preview?.images?.[0]?.source?.url;
  if (preview) return preview;
  const meta = p.media_metadata;
  if (meta && typeof meta === 'object') {
    const order = (p.gallery_data?.items || []).map(i => i.media_id);
    for (const id of [...order, ...Object.keys(meta)]) {
      const m = meta[id];
      if (m?.e === 'Image' && m.s?.u) return m.s.u;
    }
  }
  return '';
}

// Reduce raw Reddit post objects (the same shape from the official API, from
// Arctic Shift and from the Devvit app) to what shapeRedditPost accepts,
// dropping posts that were removed or deleted.
function parseRedditPosts(rawPosts) {
  const posts = [];
  for (const p of rawPosts || []) {
    if (p.removed_by_category) continue;
    const selftext = /^\[(removed|deleted)\]$/.test(p.selftext || '') ? '' : (p.selftext || '');
    posts.push({
      title: p.title || '',
      url: p.url || '',
      permalink: p.permalink || '',
      created_utc: p.created_utc || 0,
      // Self posts are markdown; flatten links and emphasis for the excerpt.
      selftext: decodeHtmlEntities(selftext)
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\*\*|__|^#+\s*/gm, ''),
      flair: (p.link_flair_text || '').trim(),
      image: redditPostImage(p),
    });
  }
  return posts.sort((a, b) => b.created_utc - a.created_utc);
}

// Application-only OAuth token (client_credentials). Cached until shortly
// before it expires; Reddit issues them for an hour.
async function getRedditToken(force = false) {
  if (!force && redditToken.value && Date.now() < redditToken.expiresAt) return redditToken.value;
  const basic = Buffer.from(`${REDDIT_CLIENT_ID}:${REDDIT_CLIENT_SECRET}`).toString('base64');
  const resp = await fetch(REDDIT_TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': REDDIT_USER_AGENT,
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`token HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data.access_token) throw new Error(`token response had no access_token (${data.error || 'unknown error'})`);
  const ttl = Number(data.expires_in) || 3600;
  redditToken = { value: data.access_token, expiresAt: Date.now() + (ttl - 60) * 1000 };
  return redditToken.value;
}

// Newest posts in a subreddit from Reddit's official API. A 401 means the
// cached token died early; fetch a fresh one and retry once.
async function fetchRedditOfficial(sub) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getRedditToken(attempt > 0);
    const resp = await fetch(`${REDDIT_API_URL}/r/${sub}/new?limit=25&raw_json=1`, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': REDDIT_USER_AGENT },
      signal: AbortSignal.timeout(15000),
    });
    if (resp.status === 401 && attempt === 0) continue;
    if (!resp.ok) throw new Error(`listing HTTP ${resp.status}`);
    const json = await resp.json();
    return parseRedditPosts((json?.data?.children || []).map(c => c?.data).filter(Boolean));
  }
  throw new Error('listing HTTP 401 after token refresh');
}

// Newest posts in a subreddit from the Arctic Shift archive.
async function fetchRedditArcticShift(sub) {
  const resp = await fetch(`${ARCTIC_SHIFT_URL}?subreddit=${sub}&limit=25&sort=desc`, {
    headers: { 'User-Agent': 'local-news-reader', Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const json = await resp.json();
  return parseRedditPosts(json?.data);
}

async function fetchReddit(slug) {
  if (slug !== REDDIT_ENABLED_SLUG) return [];
  const now = Date.now();
  if (now - redditCache.ts < REDDIT_TTL) return redditCache.items;
  if (redditInflight) return redditInflight;

  const sub = slug.replace(/-/g, ''); // longislandcity
  redditInflight = (async () => {
    let posts = null;
    let via = '';
    const ingested = redditStore.get(sub);
    if (ingested && now - ingested.ts < REDDIT_INGEST_FRESH) {
      posts = parseRedditPosts(ingested.posts);
      via = 'devvit';
    } else if (ingested) {
      console.warn(`[reddit] r/${sub} last ingested batch is ${Math.round((now - ingested.ts) / 3600000)}h old; the Devvit app may have stopped`);
    }
    if (!posts && REDDIT_CLIENT_ID && REDDIT_CLIENT_SECRET) {
      try {
        posts = await fetchRedditOfficial(sub);
        via = 'reddit api';
      } catch (e) {
        console.error(`[reddit] r/${sub} reddit api failed (${e.message}); trying arctic shift`);
      }
    }
    if (!posts) {
      try {
        posts = await fetchRedditArcticShift(sub);
        via = 'arctic shift';
      } catch (e) {
        if (ingested) {
          console.error(`[reddit] r/${sub} arctic shift failed (${e.message}); using the stale ingested batch`);
          posts = parseRedditPosts(ingested.posts);
          via = 'devvit (stale)';
        } else {
          console.error(`[reddit] r/${sub} arctic shift failed (${e.message}); serving ${redditCache.items.length} cached`);
          redditCache.ts = now; // back off an hour even on failure
          redditInflight = null;
          return redditCache.items;
        }
      }
    }
    const items = posts.map(p => shapeRedditPost(p, slug));
    redditCache = { ts: now, items };
    const newest = items[0]?.created || 0;
    const ageHours = newest ? Math.round((now / 1000 - newest) / 3600) : 0;
    console.log(`[reddit] r/${sub} via ${via}: ${items.length} posts${newest ? `, newest ${ageHours}h old` : ''}`);
    if (newest && now / 1000 - newest > REDDIT_STALE_AFTER) {
      console.warn(`[reddit] r/${sub} newest post from ${via} is ${ageHours}h old; the source may be stuck`);
    }
    redditInflight = null;
    return items;
  })();
  return redditInflight;
}

async function fetchQns(slug) {
  const key = `qns:${slug}`;
  const cached = getCached(key);
  if (cached) return cached;

  const resp = await fetch(`https://qns.com/neighborhoods/${slug}/feed/`, {
    headers: { 'User-Agent': 'local-news-reader/1.0' }
  });
  const xml = await resp.text();
  const articles = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
    const pubDateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
    const descMatch = block.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/i);
    const imgMatch = block.match(/<media:content[^>]*url="([^"]*)"[^>]*/i);
    if (titleMatch && linkMatch) {
      let timestamp = 0;
      if (pubDateMatch) {
        const parsed = new Date(pubDateMatch[1].trim());
        if (!isNaN(parsed)) timestamp = Math.floor(parsed.getTime() / 1000);
      }
      let excerpt = '';
      if (descMatch) {
        excerpt = decodeHtmlEntities(descMatch[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim());
        if (excerpt.length > 200) excerpt = excerpt.substring(0, 200) + '…';
      }
      const rawImg = imgMatch ? decodeHtmlEntities(imgMatch[1]) : '';
      const t = decodeHtmlEntities(titleMatch[1].trim());
      const address = extractAddress(t) || extractAddress(excerpt);
      articles.push({
        title: t,
        url: linkMatch[1].trim(),
        created: timestamp,
        image: rawImg ? upgradeQnsImage(rawImg) : '',
        excerpt,
        source: 'qns',
        address,
      });
    }
  }
  if (articles.length > 0) setCache(key, articles);
  return articles;
}

async function fetchYimby(slug) {
  const key = `yimby:${slug}`;
  const cached = getCached(key);
  if (cached) return cached;

  const query = slugToQuery(slug);
  const resp = await fetch(`https://newyorkyimby.com/?s=${encodeURIComponent(query)}`, {
    headers: { 'User-Agent': 'local-news-reader/1.0' }
  });
  const html = await resp.text();
  const articles = [];
  // Only the search results, which are `content-list` articles. The page also
  // carries a "popular posts" sidebar of `cp-wrap` articles (site-wide
  // reports, undated) that used to land at the bottom of every feed.
  const regex = /<article[^>]*class="content-list[^"]*"[^>]*>[\s\S]*?<\/article>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    const block = match[0];
    const titleMatch = block.match(/<h[23][^>]*>\s*<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    const dateMatch = block.match(/<time[^>]*datetime="([^"]*)"[^>]*>([\s\S]*?)<\/time>/i)
      || block.match(/<span[^>]*date[^>]*>([\s\S]*?)<\/span>/i);
    const imgMatch = block.match(/<img[^>]*src="([^"]*)"[^>]*/i);
    const excerptMatch = block.match(/<div class="content-list-excerpt"[^>]*>([\s\S]*?)<\/div>/i);
    if (titleMatch) {
      const rawDate = dateMatch ? (dateMatch[2] || dateMatch[1]).replace(/<[^>]*>/g, '').trim() : '';
      let timestamp = 0;
      if (dateMatch && dateMatch[1]) {
        const parsed = new Date(dateMatch[1]);
        if (!isNaN(parsed)) timestamp = Math.floor(parsed.getTime() / 1000);
      }
      if (!timestamp && rawDate) {
        const cleaned = rawDate.replace(/^\d+:\d+\s*(am|pm)\s+on\s+/i, '');
        const parsed = new Date(cleaned);
        if (!isNaN(parsed)) timestamp = Math.floor(parsed.getTime() / 1000);
      }
      let excerpt = '';
      if (excerptMatch) {
        excerpt = excerptMatch[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
        if (excerpt.length > 200) excerpt = excerpt.substring(0, 200) + '…';
      }
      const t = decodeHtmlEntities(titleMatch[2].replace(/<[^>]*>/g, '').trim());
      if (excerpt) excerpt = decodeHtmlEntities(excerpt);
      const address = extractAddress(t) || extractAddress(excerpt);
      articles.push({
        title: t,
        url: titleMatch[1],
        created: timestamp,
        image: imgMatch ? upgradeYimbyImage(imgMatch[1]) : '',
        excerpt,
        source: 'yimby',
        address,
      });
    }
  }
  if (articles.length > 0) setCache(key, articles);
  return articles;
}

// ── Reddit ingest endpoint (called by the Devvit sync app in devvit/) ──
// Body: { posts: { <subreddit>: [rawPost, ...], ... } }. Each batch replaces
// the previous one for that subreddit and the feed cache is invalidated so
// the next request shows the new posts right away.
app.post('/ingest/reddit', (req, res) => {
  if (!INGEST_SECRET || req.get('X-Ingest-Secret') !== INGEST_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const posts = req.body?.posts;
  if (!posts || typeof posts !== 'object' || Array.isArray(posts)) {
    return res.status(400).json({ error: 'expected { posts: { subreddit: [...] } }' });
  }
  const accepted = {};
  for (const [name, list] of Object.entries(posts)) {
    const sub = String(name).toLowerCase().replace(/^r\//, '');
    if (!/^[a-z0-9_]{1,21}$/.test(sub) || !Array.isArray(list)) continue;
    const clean = list.filter(p => p && typeof p === 'object' && !Array.isArray(p)).slice(0, REDDIT_INGEST_MAX_POSTS);
    redditStore.set(sub, { posts: clean, ts: Date.now() });
    accepted[sub] = clean.length;
  }
  if (Object.keys(accepted).length === 0) {
    return res.status(400).json({ error: 'no valid subreddit lists in body' });
  }
  saveRedditStore();
  redditCache.ts = 0; // re-read from the store on the next feed request
  console.log(`[reddit] ingested ${Object.entries(accepted).map(([s, n]) => `r/${s}: ${n}`).join(', ')}`);
  res.json({ ok: true, accepted });
});

// ── Combined feed endpoint (single request from frontend) ──
app.get('/api/:neighborhood/feed', async (req, res) => {
  const slug = req.params.neighborhood;
  const neighborhood = slug.replace(/-/g, ' ').trim();
  // Reader's phone language, sent by the client; falls back to the browser's
  // Accept-Language header for direct API hits.
  const lang = normalizeLang(req.query.lang || req.headers['accept-language']);
  // The feed is assembled fresh on every request so readers always see the
  // latest posts; don't let the browser or a proxy hold on to a response.
  res.set('Cache-Control', 'no-store');

  try {
    const [reddit, qns, yimby] = await Promise.allSettled([
      fetchReddit(slug),
      fetchQns(slug),
      fetchYimby(slug),
    ]);

    // Shallow-copy: the source fetchers return their cached arrays, and the
    // per-request steps below (translation, geocode attachment) mutate items.
    const items = [
      ...(reddit.status === 'fulfilled' ? reddit.value : []),
      ...(qns.status === 'fulfilled' ? qns.value : []),
      ...(yimby.status === 'fulfilled' ? yimby.value : []),
    ].map(item => ({ ...item }));

    items.sort((a, b) => (b.created || 0) - (a.created || 0));

    // Translate scraped text into the reader's language before responding.
    // Cached strings are free; only new posts cost a Claude call.
    if (needsTranslation(lang)) {
      try { await translateItems(items, lang); } catch (e) {
        console.error(`[translate] ${lang} feed failed, serving English:`, e.message);
      }
    }

    // Attach cached geocode results (non-blocking)
    const uncached = [];
    for (const item of items) {
      if (!item.address) continue;
      const geo = getCachedGeocode(item.address, neighborhood);
      if (geo === undefined) {
        uncached.push(item.address);
      } else if (geo) {
        item.lat = geo.lat;
        item.lng = geo.lng;
      }
      // geo === null means "looked up, not found" — no lat/lng
    }

    // Fire-and-forget: geocode uncached addresses in background
    if (uncached.length > 0) {
      (async () => {
        for (const addr of uncached) {
          try { await resolveGeocode(addr, neighborhood); } catch { /* skip */ }
        }
        saveResolvedCache();
      })();
    }

    res.json(items);
  } catch (e) {
    res.status(500).json({ error: e.message, items: [] });
  }
});

// Keep /api/geocode for edge cases
app.get('/api/geocode', async (req, res) => {
  const q = (req.query.q || '').trim();
  const neighborhood = (req.query.neighborhood || '').replace(/-/g, ' ').trim();
  if (!q) return res.json({ lat: null, lng: null });
  const result = await resolveGeocode(q, neighborhood);
  res.json(result || { lat: null, lng: null });
});

app.get('/manifest.json', (req, res) => {
  const startUrl = req.query.start || '/';
  const displayName = startUrl === '/' ? 'Local News Reader'
    : 'Local news in ' + startUrl.replace(/^\//, '').replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  res.json({
    name: displayName,
    short_name: displayName,
    description: 'Queens neighborhood news',
    start_url: startUrl,
    display: 'standalone',
    background_color: '#f5f5f5',
    theme_color: '#f5f5f5',
    icons: [{ src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }]
  });
});

// ── Basemap tile proxy ──
// The CARTO key is attached server-side so it never ships in the public HTML.
// Tiles are immutable per z/x/y, so responses are cached in memory and marked
// immutable for the browser, which keeps the key's quota usage low.
const TILE_CACHE_MAX = 2000;
const tileCache = new Map();

app.get('/map-tiles/:z/:x/:y', async (req, res) => {
  const z = Number(req.params.z);
  const x = Number(req.params.x);
  const m = /^(\d{1,7})(@2x)?\.png$/.exec(req.params.y);
  // Strict validation: these values are pasted into an upstream URL, so only
  // in-range tile coordinates are allowed through.
  if (!m || !Number.isInteger(z) || z < 0 || z > 20 || !Number.isInteger(x) || x < 0) {
    return res.status(400).end();
  }
  const y = Number(m[1]);
  const max = 2 ** z;
  if (x >= max || y >= max) return res.status(400).end();

  const retina = m[2] || '';
  const key = `${z}/${x}/${y}${retina}`;
  const hit = tileCache.get(key);
  if (hit) {
    // Refresh recency for the LRU eviction below.
    tileCache.delete(key);
    tileCache.set(key, hit);
    res.set('Content-Type', hit.type);
    res.set('Cache-Control', 'public, max-age=604800, immutable');
    return res.end(hit.body);
  }

  const upstream = `https://basemaps.cartocdn.com/light_all/${z}/${x}/${y}${retina}.png`
    + (CARTO_API_KEY ? `?key=${encodeURIComponent(CARTO_API_KEY)}` : '');
  try {
    const resp = await fetch(upstream);
    if (!resp.ok) return res.status(resp.status).end();
    const body = Buffer.from(await resp.arrayBuffer());
    const type = resp.headers.get('content-type') || 'image/png';
    if (tileCache.size >= TILE_CACHE_MAX) tileCache.delete(tileCache.keys().next().value);
    tileCache.set(key, { body, type });
    res.set('Content-Type', type);
    res.set('Cache-Control', 'public, max-age=604800, immutable');
    res.end(body);
  } catch (err) {
    console.error('Tile fetch failed', key, err.message);
    res.status(502).end();
  }
});

// ── Pages ──
app.get('/', (req, res) => {
  res.send(getHomePage());
});

app.get('/:neighborhood', async (req, res) => {
  const slug = req.params.neighborhood;
  if (slug === 'favicon.ico') return res.status(404).end();
  const ogImage = await fetchWikiImage(slug);
  res.send(getNeighborhoodPage(slug, ogImage));
});


function getHomePage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="default">
  <meta name="theme-color" content="#f5f5f5">
  <link rel="manifest" href="/manifest.json">
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>📰</text></svg>">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 320px) and (device-height: 568px) and (-webkit-device-pixel-ratio: 2)" href="/splash-640x1136.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 375px) and (device-height: 667px) and (-webkit-device-pixel-ratio: 2)" href="/splash-750x1334.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 414px) and (device-height: 736px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1242x2208.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 375px) and (device-height: 812px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1125x2436.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 414px) and (device-height: 896px) and (-webkit-device-pixel-ratio: 2)" href="/splash-828x1792.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 414px) and (device-height: 896px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1242x2688.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 390px) and (device-height: 844px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1170x2532.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 428px) and (device-height: 926px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1284x2778.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 393px) and (device-height: 852px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1179x2556.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 430px) and (device-height: 932px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1290x2796.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 402px) and (device-height: 874px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1206x2622.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 440px) and (device-height: 956px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1320x2868.png">
  <title>Local News Reader</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Lora:wght@600;700&display=swap" rel="stylesheet">
  <script src="https://unpkg.com/pulltorefreshjs@0.1.22/dist/index.umd.min.js"></script>
  <style>${getStyles()}</style>
</head>
<body ontouchstart="">
  <div class="container">
    <h1>Local News Reader</h1>
    <p>Queens neighborhood news from Reddit, QNS, and YIMBY.</p>
    <div class="hood-grid">
      <a href="/long-island-city">Long Island City</a>
      <a href="/astoria">Astoria</a>
      <a href="/jackson-heights">Jackson Heights</a>
      <a href="/flushing">Flushing</a>
      <a href="/sunnyside">Sunnyside</a>
      <a href="/forest-hills">Forest Hills</a>
      <a href="/ridgewood">Ridgewood</a>
      <a href="/middle-village">Middle Village</a>
      <a href="/far-rockaway">Far Rockaway</a>
      <a href="/jamaica">Jamaica</a>
    </div>
  </div>
  <script>${getPullToRefreshScript()}<\/script>
</body>
</html>`;
}

function getNeighborhoodPage(slug, ogImage = '') {
  const displayName = slug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="default">
  <meta name="apple-mobile-web-app-title" content="Local news in ${displayName}">
  <meta name="theme-color" content="#f5f5f5">
  <link rel="manifest" href="/manifest.json?start=/${slug}">
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>📰</text></svg>">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 320px) and (device-height: 568px) and (-webkit-device-pixel-ratio: 2)" href="/splash-640x1136.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 375px) and (device-height: 667px) and (-webkit-device-pixel-ratio: 2)" href="/splash-750x1334.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 414px) and (device-height: 736px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1242x2208.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 375px) and (device-height: 812px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1125x2436.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 414px) and (device-height: 896px) and (-webkit-device-pixel-ratio: 2)" href="/splash-828x1792.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 414px) and (device-height: 896px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1242x2688.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 390px) and (device-height: 844px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1170x2532.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 428px) and (device-height: 926px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1284x2778.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 393px) and (device-height: 852px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1179x2556.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 430px) and (device-height: 932px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1290x2796.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 402px) and (device-height: 874px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1206x2622.png">
  <link rel="apple-touch-startup-image" media="screen and (device-width: 440px) and (device-height: 956px) and (-webkit-device-pixel-ratio: 3)" href="/splash-1320x2868.png">
  <title>Local news in ${displayName}</title>
  <meta property="og:title" content="Local news in ${displayName}">
  ${ogImage ? `<meta property="og:image" content="${ogImage}">` : ''}
  <meta property="og:type" content="website">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Lora:wght@600;700&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"><\/script>
  <script src="https://unpkg.com/pulltorefreshjs@0.1.22/dist/index.umd.min.js"><\/script>
  <style>${getStyles()}</style>
</head>
<body ontouchstart="" class="feed-page">
  <div id="loading" class="loading" style="opacity:0"><div class="spinner"></div></div>
  <div class="container">
    <div id="page-feed">
      <header>
        <h1>${displayName}</h1>
        <div class="filter-tabs">
          <button class="filter-tab active" data-source="all">All</button>
          ${slug === REDDIT_ENABLED_SLUG ? '<button class="filter-tab" data-source="reddit">Reddit</button>' : ''}
          <button class="filter-tab" data-source="qns">QNS</button>
          <button class="filter-tab" data-source="yimby">YIMBY</button>
          <button type="button" class="settings-link" aria-label="Settings">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </div>
      </header>
      <div class="feed-container">
        <ul id="feed" class="post-list"></ul>
      </div>
    </div>

    <div id="page-settings" style="display:none">
      <header>
        <button type="button" class="back">&larr; Back</button>
        <h1>Settings</h1>
      </header>
      <div class="settings-list">
        <div class="settings-row" id="crimeRow">
          <div class="settings-label">
            <span class="settings-title">Show crime stories</span>
            <span class="settings-desc">Include articles about crime, police, and arrests</span>
          </div>
          <div class="ios-toggle" id="crimeToggle"><div class="ios-knob"></div></div>
        </div>
      </div>
    </div>
  </div>

  <script>
    const SLUG = '${slug}';
    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    const CRIME_KEYWORDS = ['crime', 'shooting', 'stabbing', 'robbery', 'assault', 'murder', 'arrest', 'theft', 'burglary', 'homicide', 'nypd', 'police', 'suspect', 'victim', 'fatal'];

    function preloadThumb(src) {
      return new Promise(function(resolve) {
        var img = new Image();
        img.onload = function() {
          // Reddit serves a 130x60 "it was probably deleted" placeholder (as a
          // 404 that still decodes as an image) for removed images. Drop it.
          var deleted = /(^|\\.)redd\\.it$/.test(new URL(src, location.href).hostname)
            && img.naturalWidth === 130 && img.naturalHeight === 60;
          resolve(deleted ? null : img);
        };
        img.onerror = function() { resolve(null); };
        img.src = src;
      });
    }

    function isCrime(text) {
      const lower = text.toLowerCase();
      return CRIME_KEYWORDS.some(k => lower.includes(k));
    }

    // Crime keywords are English, so match against the untranslated text
    // when the feed came back translated.
    function crimeText(item) {
      return (item.titleOriginal || item.title) + ' ' + (item.flair || '') + ' ' + (item.excerptOriginal || item.excerpt || '');
    }

    function showCrime() { return localStorage.getItem('showCrime') === '1'; }

    let activeSource = 'all';

    document.querySelectorAll('.filter-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelector('.filter-tab.active').classList.remove('active');
        tab.classList.add('active');
        activeSource = tab.dataset.source;
        filterFeed();
      });
    });

    async function filterFeed() {
      document.querySelectorAll('.post-item').forEach(el => {
        const sourceHidden = activeSource !== 'all' && el.dataset.source !== activeSource;
        const crimeHidden = el.dataset.crime === 'true' && !showCrime();
        el.style.display = (sourceHidden || crimeHidden) ? 'none' : '';
      });
      // Load more if not enough visible posts
      let visible = 0;
      document.querySelectorAll('.post-item').forEach(el => { if (el.style.display !== 'none') visible++; });
      if (visible < PAGE_SIZE && rendered < allItems.length) {
        await loadMore();
        filterFeed();
        return;
      }
      // Invalidate maps that were hidden and are now visible
      requestAnimationFrame(function() {
        allMaps.forEach(function(m) { m.invalidateSize(); });
      });
    }

    const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

    function timeAgo(epoch) {
      if (!epoch) return '';
      const now = Date.now();
      const diff = now / 1000 - epoch;
      if (diff < 0) return '';
      const m = Math.floor(diff / 60);
      if (m < 60) return m + (m === 1 ? ' minute ago' : ' minutes ago');
      const h = Math.floor(diff / 3600);
      if (h < 8) return h + (h === 1 ? ' hour ago' : ' hours ago');
      const d = new Date(epoch * 1000);
      const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      const today = new Date(now);
      // "Today" / "Yesterday" / day-of-week within 7 days / full date beyond
      const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const daysAgo = Math.floor((startOfToday - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
      if (daysAgo === 0) return 'Today at ' + time;
      if (daysAgo === 1) return 'Yesterday at ' + time;
      if (daysAgo < 7) return DAYS[d.getDay()] + ' at ' + time;
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' at ' + time;
    }

    function esc(s) {
      const d = document.createElement('div');
      d.textContent = s;
      return d.innerHTML;
    }

    const retina = window.devicePixelRatio > 1 ? '@2x' : '';
    const tileUrl = '/map-tiles/{z}/{x}/{y}' + retina + '.png';
    const mapOpts = { zoomControl: false, scrollWheelZoom: false, dragging: false, touchZoom: false, doubleClickZoom: false, boxZoom: false, keyboard: false, attributionControl: false };
    const dotOpts = { radius: 7, color: '#000', fillColor: '#000', fillOpacity: 1, weight: 0 };

    var allMaps = [];
    function initMap(id, lat, lng) {
      const el = document.getElementById(id);
      if (!el) return;
      const map = L.map(el, mapOpts).setView([lat, lng], 15);
      L.tileLayer(tileUrl, { maxZoom: 19 }).addTo(map);
      L.circleMarker([lat, lng], dotOpts).addTo(map);
      allMaps.push(map);
      // Leaflet reads the container size at init. If the container isn't at its
      // final width yet (still visibility:hidden, image reflow, filter unhide),
      // only the left tiles load and the overlay clip is too small to paint the
      // centered dot. Recompute size on the next frame and whenever it changes,
      // then re-center so the marker stays put.
      let removed = false;
      function refresh() {
        if (removed) return;
        map.invalidateSize({ animate: false });
        map.setView([lat, lng], 15, { animate: false });
      }
      requestAnimationFrame(refresh);
      let observer = null;
      if (window.ResizeObserver) {
        observer = new ResizeObserver(function() { refresh(); });
        observer.observe(el);
      }
      // A feed refresh removes old maps; the detached container still fires
      // one last resize, which must not touch the torn-down map.
      map.on('unload', function() {
        removed = true;
        if (observer) observer.disconnect();
      });
    }

    const feedStart = Date.now();
    const spinnerTimer = setTimeout(function() {
      var el = document.getElementById('loading');
      if (el) el.style.opacity = '1';
    }, 300);

    const PAGE_SIZE = 20;
    let allItems = [];
    let allImages = [];
    let rendered = 0;
    let loadingMore = false;
    let mapCounter = 0;
    let feedGen = 0; // bumped by resetFeed so in-flight renders of the old list bail

    function renderCard(item, img) {
      const ul = document.getElementById('feed');
      const crime = isCrime(crimeText(item));
      const li = document.createElement('li');
      li.className = 'post-item';
      li.dataset.crime = crime;
      li.dataset.source = item.source;
      const sourceHidden = activeSource !== 'all' && item.source !== activeSource;
      if ((crime && !showCrime()) || sourceHidden) li.style.display = 'none';

      const date = item.created ? timeAgo(item.created) : '';
      const sourceLabel = { reddit: 'Reddit', qns: 'QNS', yimby: 'YIMBY' }[item.source] || '';

      const mapId = 'map-' + (mapCounter++);
      const hasCoords = item.lat && item.lng;
      const hasAddress = !!item.address;
      const hasMap = hasCoords || hasAddress;
      const mapHtml = hasCoords ? '<div class="card-map" id="' + mapId + '"></div>'
        : hasAddress ? '<div class="card-map-placeholder" id="' + mapId + '" data-address="' + esc(item.address) + '"></div>'
        : '';
      let topHtml = '';
      if (img) {
        img.className = 'thumb';
        img.style.aspectRatio = img.naturalWidth + '/' + img.naturalHeight;
        if (hasMap) {
          topHtml = '<div class="media-row"><div class="thumb-slot"></div>' + mapHtml + '</div>';
        } else {
          topHtml = '<div class="thumb-slot"></div>';
        }
      } else if (hasMap) {
        // No photo: show the map above the story text instead of below it.
        topHtml = mapHtml;
      }

      li.innerHTML = topHtml +
        '<a href="' + esc(item.url) + '"' + (isMobile ? '' : ' target="_blank"') + ' class="post-title">' + esc(item.title) + '</a>' +
        (item.excerpt ? '<p class="excerpt">' + esc(item.excerpt) + '</p>' : '') +
        '<span class="meta">' + sourceLabel + (date ? ' &middot; ' + date : '') + '</span>';

      const slot = li.querySelector('.thumb-slot');
      if (slot && img) slot.replaceWith(img);

      li.dataset.href = item.url;
      if (isMobile) {
        li.addEventListener('touchstart', function() {
          this.querySelector('.post-title').style.textDecoration = 'underline';
        }, { passive: true });
        li.addEventListener('touchend', function() {
          this.querySelector('.post-title').style.textDecoration = '';
        });
        li.addEventListener('touchcancel', function() {
          this.querySelector('.post-title').style.textDecoration = '';
        });
      }
      li.addEventListener('click', function(e) {
        if (e.target.closest('.card-map, .card-map-placeholder')) return;
        e.preventDefault();
        if (isMobile) {
          location.href = this.dataset.href;
        } else {
          window.open(this.dataset.href, '_blank');
        }
      });

      ul.appendChild(li);

      if (hasCoords) {
        initMap(mapId, item.lat, item.lng);
      } else if (hasAddress) {
        fetch('/api/geocode?q=' + encodeURIComponent(item.address) + '&neighborhood=' + SLUG)
          .then(r => r.json())
          .then(geo => {
            const el = document.getElementById(mapId);
            if (!el || !geo.lat || !geo.lng) {
              if (el) {
                const row = el.closest('.media-row');
                if (row) { const img = row.querySelector('.thumb'); if (img) row.parentNode.insertBefore(img, row); row.remove(); }
                else el.remove();
              }
              return;
            }
            el.className = 'card-map';
            el.classList.remove('card-map-placeholder');
            initMap(mapId, geo.lat, geo.lng);
          })
          .catch(() => {
            const el = document.getElementById(mapId);
            if (el) {
              const row = el.closest('.media-row');
              if (row) { const img = row.querySelector('.thumb'); if (img) row.parentNode.insertBefore(img, row); row.remove(); }
              else el.remove();
            }
          });
      }

      return li;
    }

    async function loadMore() {
      if (loadingMore || rendered >= allItems.length) return;
      loadingMore = true;

      // Load enough items to show PAGE_SIZE visible posts
      let shown = 0;
      let end = rendered;
      while (end < allItems.length && shown < PAGE_SIZE) {
        const item = allItems[end];
        const sourceMatch = activeSource === 'all' || item.source === activeSource;
        const crime = isCrime(crimeText(item));
        const crimeMatch = !crime || showCrime();
        if (sourceMatch && crimeMatch) shown++;
        end++;
      }

      const batch = allItems.slice(rendered, end);
      const batchImages = allImages.slice(rendered, end);
      const gen = feedGen;
      const imgs = await Promise.all(batch.map((item, i) => batchImages[i] || (item.image ? preloadThumb(item.image) : Promise.resolve(null))));
      if (gen !== feedGen) return; // feed was replaced while images loaded

      batch.forEach((item, i) => {
        const li = renderCard(item, imgs[i]);
        li.style.opacity = '1';
        li.style.transition = 'none';
      });

      rendered = end;
      loadingMore = false;
    }

    // Tear down the rendered feed so renderFeed can draw a fresh list.
    function resetFeed() {
      allMaps.forEach(function(m) { m.remove(); });
      allMaps = [];
      document.getElementById('feed').innerHTML = '';
      allItems = [];
      allImages = [];
      rendered = 0;
      loadingMore = false;
      feedGen++;
    }

    async function renderFeed(items) {
      const loadingEl = document.getElementById('loading');
      const ul = document.getElementById('feed');

      if (!items.length) {
        ul.innerHTML = '<li class="empty">No articles found</li>';
        if (loadingEl) loadingEl.remove();
        return;
      }

      allItems = items;
      loadingMore = true; // hold off infinite scroll until the first page is in
      if (items[0] && items[0].lang) document.documentElement.lang = items[0].lang;
      const firstBatch = items.slice(0, PAGE_SIZE);

      // Preload images for first batch
      const gen = feedGen;
      const imgPromises = firstBatch.map(item => item.image ? preloadThumb(item.image) : Promise.resolve(null));
      const loadedImages = await Promise.all(imgPromises);
      if (gen !== feedGen) return; // feed was replaced while images loaded
      const fast = Date.now() - feedStart < 500;

      firstBatch.forEach((item, i) => renderCard(item, loadedImages[i]));
      rendered = firstBatch.length;
      loadingMore = false;

      // Preload remaining images in the background
      allImages = new Array(items.length).fill(null);
      items.slice(PAGE_SIZE).forEach((item, i) => {
        if (item.image) {
          preloadThumb(item.image).then(img => { allImages[PAGE_SIZE + i] = img; });
        }
      });

      // Remove loading and show cards
      clearTimeout(spinnerTimer);
      if (loadingEl) loadingEl.remove();
      document.querySelector('.container').style.visibility = 'visible';
      requestAnimationFrame(function() {
        allMaps.forEach(function(m) { m.invalidateSize(); });
      });
      if (!fast) {
        ul.querySelectorAll('.post-item').forEach(li => li.classList.add('hidden'));
        requestAnimationFrame(() => {
          ul.querySelectorAll('.post-item').forEach(li => li.classList.add('visible'));
          setTimeout(() => {
            ul.querySelectorAll('.post-item').forEach(li => { li.classList.remove('hidden', 'visible'); });
          }, 300);
        });
      }
    }

    // Infinite scroll
    window.addEventListener('scroll', function() {
      if (rendered >= allItems.length) return;
      if (window.innerHeight + window.scrollY >= document.body.offsetHeight - 500) {
        loadMore();
      }
    });

    // Ask for the feed in the phone's language; the server translates and
    // caches, and serves English untouched.
    const LANG = navigator.language || '';
    function fetchFeed() {
      return fetch('/api/' + SLUG + '/feed?lang=' + encodeURIComponent(LANG))
        .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
    }

    let lastFetched = 0;
    fetchFeed()
      .then(items => { lastFetched = Date.now(); return renderFeed(items); })
      .catch(() => {
        document.querySelector('.container').style.visibility = 'visible';
        document.getElementById('loading').innerHTML = '<span style="color:#999;font-size:15px">Failed to load news</span>';
      });

    // As a home-screen app the page stays alive in the background for days,
    // so without this a reopened app kept showing whatever it loaded last
    // time. Refetch when the app comes back to the foreground (or is restored
    // from the back/forward cache) and redraw only if the list changed.
    const REFRESH_AFTER = 60 * 1000;
    let refreshing = null;
    function feedKey(items) { return items.map(i => i.url).join('|'); }
    function refreshFeed() {
      if (refreshing || document.hidden) return;
      if (Date.now() - lastFetched < REFRESH_AFTER) return;
      refreshing = fetchFeed()
        .then(items => {
          lastFetched = Date.now();
          if (allItems.length && feedKey(items) === feedKey(allItems)) return;
          resetFeed();
          window.scrollTo(0, 0);
          return renderFeed(items);
        })
        .catch(() => {}) // keep showing what we have; next foreground retries
        .finally(() => { refreshing = null; });
    }
    document.addEventListener('visibilitychange', function() {
      if (!document.hidden) refreshFeed();
    });
    window.addEventListener('pageshow', function(e) {
      if (e.persisted) refreshFeed();
    });

    // Instant settings navigation — toggle visibility, no DOM destruction
    const pageFeed = document.getElementById('page-feed');
    const pageSettings = document.getElementById('page-settings');
    const DISPLAY = SLUG.replace(/-/g, ' ').replace(/\\b\\w/g, c => c.toUpperCase());

    // Init toggle once since it's always in the DOM
    const toggle = document.getElementById('crimeToggle');
    if (localStorage.getItem('showCrime') === '1') toggle.classList.add('on');
    toggle.addEventListener('click', () => {
      const isOn = toggle.classList.toggle('on');
      localStorage.setItem('showCrime', isOn ? '1' : '0');
    });

    function showSettings() {
      pageFeed.style.display = 'none';
      pageSettings.style.display = '';
      document.title = 'Settings';
      window.scrollTo(0, 0);
    }

    function showFeed() {
      pageSettings.style.display = 'none';
      pageFeed.style.display = '';
      document.title = 'Local news in ' + DISPLAY;
      filterFeed();
    }

    ${getPullToRefreshScript()}

    let navLock = false;
    document.querySelector('.container').addEventListener('click', (e) => {
      if (navLock) return;
      const settings = e.target.closest('.settings-link');
      const back = e.target.closest('.back');
      if (settings) {
        e.preventDefault();
        navLock = true;
        showSettings();
        setTimeout(() => { navLock = false; }, 100);
      } else if (back) {
        e.preventDefault();
        navLock = true;
        showFeed();
        setTimeout(() => { navLock = false; }, 100);
      }
    });
  <\/script>
</body>
</html>`;
}

function getPullToRefreshScript() {
  return `
    (function() {
      const isPWA = window.navigator.standalone ||
                    window.matchMedia('(display-mode: standalone)').matches;
      if (!isPWA || typeof PullToRefresh === 'undefined') return;
      const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 512 512"><path fill="currentColor" d="M142.9 142.9c62.2-62.2 162.7-62.5 225.3-1L327 183c-6.9 6.9-8.9 17.2-5.2 26.2s12.5 14.8 22.2 14.8H472c13.3 0 24-10.7 24-24V72c0-9.7-5.8-18.5-14.8-22.2s-19.3-1.7-26.2 5.2L413.4 96.6c-87.6-86.5-228.7-86.2-315.8 1C73.2 122 55.6 150.7 44.8 181.4c-5.9 16.7 2.9 34.9 19.5 40.8s34.9-2.9 40.8-19.5c7.7-21.8 20.2-42.3 37.8-59.8zM16 312v7.6 .7V440c0 9.7 5.8 18.5 14.8 22.2s19.3 1.7 26.2-5.2l41.6-41.6c87.6 86.5 228.7 86.2 315.8-1c24.4-24.4 42.1-53.1 52.9-83.7c5.9-16.7-2.9-34.9-19.5-40.8s-34.9 2.9-40.8 19.5c-7.7 21.8-20.2 42.3-37.8 59.8c-62.2 62.2-162.7 62.5-225.3 1L185 329c6.9-6.9 8.9-17.2 5.2-26.2s-12.5-14.8-22.2-14.8H48.4h-.7H40c-13.3 0-24 10.7-24 24z"/></svg>';
      PullToRefresh.init({
        mainElement: 'body',
        onRefresh: function() { window.location.reload(); },
        distThreshold: 60,
        distMax: 500,
        distReload: 50,
        instructionsPullToRefresh: ' ',
        instructionsReleaseToRefresh: ' ',
        instructionsRefreshing: ' ',
        refreshTimeout: 500,
        iconArrow: icon,
        iconRefreshing: icon
      });
    })();
  `;
}

function getStyles() {
  return `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, sans-serif; font-size: 15px; background: #f5f5f5; color: #333; touch-action: pan-x pan-y; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
    .container { max-width: 720px; margin: 0 auto; padding: 24px; }
    .feed-page .container { visibility: hidden; }
    header { margin-bottom: 24px; }
    h1 { font-family: 'Lora', Georgia, serif; font-size: 40px; line-height: 1; margin: 0 0 12px; padding: 0; }
    h2 { font-size: 16px; margin-bottom: 12px; }
    h2 a { color: #333; text-decoration: none; }
    a, button { touch-action: manipulation; }
    .ios-toggle { width: 50px; height: 30px; border-radius: 15px; background: #ddd; position: relative; cursor: pointer; transition: background 0.2s; flex-shrink: 0; }
    .ios-toggle.on { background: #333; }
    .ios-knob { width: 26px; height: 26px; border-radius: 13px; background: #fff; position: absolute; top: 2px; left: 2px; transition: transform 0.2s; box-shadow: 0 1px 3px rgba(0,0,0,0.2); }
    .ios-toggle.on .ios-knob { transform: translateX(20px); }
    .settings-link { margin-left: auto; color: #999; padding: 4px; background: none; border: none; cursor: pointer; -webkit-tap-highlight-color: transparent; user-select: none; }
    .settings-link:active { color: #999; }
    .settings-list { max-width: 720px; }
    .settings-row { display: flex; align-items: center; justify-content: space-between; padding: 16px 0; }
    .settings-label { flex: 1; margin-right: 16px; }
    .settings-title { display: block; font-size: 16px; font-weight: 500; color: #333; }
    .settings-desc { display: block; font-size: 13px; color: #999; margin-top: 2px; }
    #page-settings header { margin-top: 0; margin-bottom: 8px; }
    #page-settings h1 { margin-top: 16px; margin-bottom: 0; }
    .back { color: #666; text-decoration: none; font-size: 14px; display: inline-block; margin-bottom: 8px; background: none; border: none; cursor: pointer; padding: 0; font-family: inherit; -webkit-tap-highlight-color: transparent; }
    .back:active { color: #666; }
    .filter-tabs { display: flex; align-items: center; gap: 8px; margin: 20px 0 16px; flex-wrap: wrap; }
    .filter-tab { padding: 6px 16px; border: none; border-radius: 20px; background: #e8e8e8; color: #666; font-family: system-ui, sans-serif; font-size: 14px; font-weight: 600; cursor: pointer; transition: background 0.15s, color 0.15s; }
    .filter-tab.active { background: #333; color: #fff; }
    * { -webkit-tap-highlight-color: transparent; }
    .feed-container { }
    .loading { position: fixed; top: 44%; left: 50%; transform: translate(-50%, -50%); }
    .spinner { width: 48px; height: 48px; border: 4px solid #ddd; border-top-color: #999; border-radius: 50%; animation: spin 0.6s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .ptr--refresh .ptr--icon { animation: spin 0.8s linear infinite; }
    .post-list { list-style: none; display: flex; flex-direction: column; gap: 20px; }
    .post-item { padding: 16px; background: #fff; border-radius: 20px; box-shadow: 0 4px 16px rgba(0,0,0,0.08); cursor: pointer; }
    .post-item.hidden { opacity: 0; transition: opacity 0.3s; }
    .post-item.hidden.visible { opacity: 1; }
    .post-title { font-family: 'Lora', Georgia, serif; color: #333; text-decoration: none; font-size: 20px; font-weight: 700; display: block; line-height: 1.3; padding-right: 12px; }
    .meta { font-size: 14px; color: #aaa; margin-top: 6px; display: block; }
    .excerpt { font-size: 15px; color: #666; margin-top: 4px; line-height: 1.5; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .thumb { width: calc(100% + 32px); margin: -16px -16px 12px -16px; border-radius: 20px 20px 0 0; display: block; background: #f5f5f5; }
    .media-row { display: flex; margin: -16px -16px 12px -16px; gap: 2px; }
    .media-row .thumb { width: 50%; height: 200px; margin: 0; border-radius: 20px 0 0 0; flex-shrink: 0; object-fit: cover; object-position: center; }
    .media-row .card-map { width: 50%; height: 200px; margin: 0; border-radius: 0 20px 0 0; overflow: hidden; }
    .media-row .card-map .leaflet-container { border-radius: 0 20px 0 0; }
    .media-row .card-map-placeholder { width: 50%; height: 200px; margin: 0; border-radius: 0 20px 0 0; background: #f5f5f5; animation: pulse 1.5s ease-in-out infinite; }
    .card-map { width: calc(100% + 32px); height: 160px; margin: -16px -16px 12px -16px; border-radius: 20px 20px 0 0; overflow: hidden; }
    .card-map .leaflet-container { border-radius: 20px 20px 0 0; }
    .card-map-placeholder { width: calc(100% + 32px); height: 160px; margin: -16px -16px 12px -16px; border-radius: 20px 20px 0 0; background: #f5f5f5; animation: pulse 1.5s ease-in-out infinite; }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.6; } }
    .empty { color: #999; font-size: 14px; padding: 20px 0; }
    .hood-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; margin-top: 20px; }
    .hood-grid a { display: block; padding: 14px 16px; background: #fff; border-radius: 12px; color: #333; text-decoration: none; font-size: 15px; font-weight: 500; box-shadow: 0 2px 8px rgba(0,0,0,0.06); transition: all 0.15s; }
    @media (hover: hover) {
      h2 a:hover { text-decoration: underline; }
      .settings-link:hover { color: #333; }
      .back:hover { color: #333; }
      .filter-tab:not(.active):hover { background: #ddd; }
      @media (hover: hover) { .post-item:hover .post-title { text-decoration: underline; } }
      .post-item:active .post-title { text-decoration: underline; }
      .hood-grid a:hover { background: #333; color: #fff; box-shadow: 0 4px 16px rgba(0,0,0,0.12); }
    }
  `;
}

app.listen(port, () => {
  console.log(`Server is running at http://localhost:${port}`);
});
