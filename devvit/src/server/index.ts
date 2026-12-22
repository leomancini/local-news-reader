// Devvit app that keeps the Local News Reader's Reddit tab fresh.
//
// Reddit no longer serves RSS or anonymous JSON listings to servers, and new
// Data API apps are gated per account, so this app runs on Reddit's own
// Developer Platform instead. Every 15 minutes (see devvit.json) it reads the
// newest posts in each configured subreddit through the Devvit Reddit client
// and POSTs them to the news reader server's /ingest/reddit endpoint, which
// stores them on disk and serves the feed from there.
//
// The only outbound call is the fetch to the ingest URL. Reddit has to approve
// that domain for this app before fetch() works; until then the sync logs a
// fetch error and the server keeps using its other Reddit sources.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, getServerPort, reddit, settings } from '@devvit/web/server';
import type { Post } from '@devvit/web/server';

const POSTS_PER_SUBREDDIT = 25;
const DEFAULT_SUBREDDITS = 'longislandcity';

// What the server's parseRedditPosts() expects: the raw Reddit API field
// names it already handles for the Data API and Arctic Shift, plus `image`,
// which we resolve here because the Devvit Post model exposes galleries and
// previews differently from the raw API.
type RawPost = {
  id: string;
  title: string;
  url: string;
  permalink: string;
  created_utc: number;
  selftext: string;
  author: string;
  link_flair_text: string;
  removed_by_category?: string;
  stickied: boolean;
  over_18: boolean;
  image: string;
};

type SyncResult = {
  subreddits: Record<string, number>;
  posted: boolean;
  error?: string;
};

type JsonRsp = Record<string, unknown>;

const server = createServer(onReq);
server.on('error', (err) => console.error(`server error; ${err.stack}`));
server.listen(getServerPort(), () => console.log(`http://localhost:${getServerPort()}`));

async function onReq(req: IncomingMessage, rsp: ServerResponse): Promise<void> {
  try {
    await route(req, rsp);
  } catch (err) {
    const msg = `server error; ${err instanceof Error ? err.stack : err}`;
    console.error(msg);
    writeJson(500, { status: 'error', error: msg }, rsp);
  }
}

async function route(req: IncomingMessage, rsp: ServerResponse): Promise<void> {
  const path = (req.url || '').split('?')[0];
  if (req.method !== 'POST') return writeJson(404, { status: 'error', error: 'not found' }, rsp);

  switch (path) {
    case '/internal/scheduler/sync-reddit':
    case '/internal/on/app/install':
    case '/internal/on/app/upgrade': {
      // Scheduler and trigger handlers: run the sync, report status.
      const result = await sync();
      return writeJson(200, { status: 'ok', ...result }, rsp);
    }
    case '/internal/on/menu/sync': {
      // Moderator menu item: run the sync and show the outcome as a toast.
      const result = await sync();
      const total = Object.values(result.subreddits).reduce((a, b) => a + b, 0);
      const text = result.posted
        ? `Sent ${total} post(s) to the news reader.`
        : `Sync failed: ${result.error || 'unknown error'}`;
      return writeJson(200, { showToast: { text, appearance: result.posted ? 'success' : 'neutral' } }, rsp);
    }
    default:
      return writeJson(404, { status: 'error', error: 'not found' }, rsp);
  }
}

// Read the newest posts from each configured subreddit and POST them to the
// ingest URL. Never throws: failures are logged and reported in the result so
// the scheduler sees a 200 and simply tries again next tick.
async function sync(): Promise<SyncResult> {
  const result: SyncResult = { subreddits: {}, posted: false };
  const subs = await configuredSubreddits();
  const payload: Record<string, RawPost[]> = {};

  for (const sub of subs) {
    try {
      const posts = await reddit.getNewPosts({ subredditName: sub, limit: POSTS_PER_SUBREDDIT }).all();
      payload[sub] = posts.map(toRawPost);
      result.subreddits[sub] = payload[sub].length;
      console.log(`[sync] r/${sub}: ${posts.length} posts`);
    } catch (err) {
      console.error(`[sync] r/${sub}: failed to read posts; ${err instanceof Error ? err.message : err}`);
    }
  }

  if (Object.keys(payload).length === 0) {
    result.error = 'no subreddits could be read';
    return result;
  }

  const ingestUrl = (await settings.get<string>('ingestUrl')) || '';
  const ingestSecret = (await settings.get<string>('ingestSecret')) || '';
  if (!ingestUrl || !ingestSecret) {
    result.error = 'ingestUrl / ingestSecret settings are not set (npx devvit settings set ...)';
    console.error(`[sync] ${result.error}`);
    return result;
  }

  try {
    const rsp = await fetch(ingestUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Ingest-Secret': ingestSecret,
      },
      body: JSON.stringify({ posts: payload, source: 'devvit', sentAt: new Date().toISOString() }),
    });
    if (!rsp.ok) {
      const text = await rsp.text().catch(() => '');
      throw new Error(`HTTP ${rsp.status}: ${text.slice(0, 200)}`);
    }
    result.posted = true;
    console.log(`[sync] posted ${JSON.stringify(result.subreddits)} to ${new URL(ingestUrl).host}`);
  } catch (err) {
    result.error = `posting to ingest URL failed: ${err instanceof Error ? err.message : err}`;
    console.error(`[sync] ${result.error}`);
  }
  return result;
}

async function configuredSubreddits(): Promise<string[]> {
  const raw = (await settings.get<string>('subreddits')) || DEFAULT_SUBREDDITS;
  const subs = raw
    .split(',')
    .map((s) => s.trim().replace(/^r\//i, '').toLowerCase())
    .filter(Boolean);
  return subs.length ? subs : [DEFAULT_SUBREDDITS];
}

function toRawPost(post: Post): RawPost {
  // Galleries expose their images directly; single image posts have the
  // full-size media URL as `url`, which the server already picks up. Link
  // posts only have a small thumbnail, which is not worth showing as a card.
  const gallery = post.gallery.find((g) => g.url);
  return {
    id: post.id,
    title: post.title,
    url: post.url,
    permalink: post.permalink,
    created_utc: Math.floor(post.createdAt.getTime() / 1000),
    selftext: post.body || '',
    author: post.authorName,
    link_flair_text: post.flair?.text || '',
    removed_by_category: post.removed ? (post.removedByCategory || 'moderator') : post.removedByCategory,
    stickied: post.stickied,
    over_18: post.nsfw,
    image: gallery?.url || '',
  };
}

function writeJson(status: number, json: JsonRsp, rsp: ServerResponse): void {
  const body = JSON.stringify(json);
  rsp.writeHead(status, {
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json',
  });
  rsp.end(body);
}
