# local-news-reader-2 (Devvit sync app)

## Overview

Local News Reader is a small website that shows Long Island City neighborhood
news in one place: local news sites plus the newest posts from
r/longislandcity. This app is what keeps the Reddit part of that page up to
date.

It has no posts, no UI and nothing for community members to interact with.
Every 15 minutes it reads the newest public posts in the configured subreddit
(title, link, body text, flair, image and posting time) and sends them to the
Local News Reader server at `local-news-reader.noshado.ws`, which lists them
with links back to the Reddit threads. It does not send usernames, does not
read comments, votes or messages, and does not post, comment, vote or
moderate.

It is for the operator of the Local News Reader only. It is unlisted and is
not meant to be installed by other communities.

Operational notes:

- The only outside connection is an HTTPS POST to
  `local-news-reader.noshado.ws/ingest/reddit`, authenticated with a shared
  secret held in the app's settings.
- Each batch replaces the previous one on the server, so a post removed or
  deleted on Reddit drops out of the news reader at the next sync.
- Moderators of the subreddit where it is installed get one menu item,
  "Sync Reddit posts now", that runs the same sync on demand.
- Terms: <https://local-news-reader.noshado.ws/devvit/terms.html>.
  Privacy: <https://local-news-reader.noshado.ws/devvit/privacy.html>.

## How it works

Reddit no longer serves RSS or anonymous JSON listings to servers and gates
new Data API apps per account, so instead of the server pulling from Reddit,
this app runs *inside* Reddit and pushes to the server:

1. Every 15 minutes (`scheduler.tasks` in `devvit.json`) it reads the newest
   25 posts of each configured subreddit with the Devvit Reddit client.
2. It POSTs them as JSON to the server's `/ingest/reddit` endpoint with the
   shared secret in the `X-Ingest-Secret` header.
3. The server keeps the batch in `reddit-ingest.json` and serves the feed from
   it while it is fresh (under 3 hours old), falling back to Reddit's Data API
   and Arctic Shift otherwise.

There is no UI. A moderator menu item on the subreddit ("Sync Reddit posts
now") runs the same sync on demand, which is handy while playtesting.

## Files

| File | Purpose |
| --- | --- |
| `devvit.json` | App config: name, Reddit + HTTP permissions, the cron task, the menu item, and the three global settings. |
| `src/server/index.ts` | The whole app: routes for the cron task, install/upgrade triggers and the menu item, plus the sync itself. |
| `package.json` | Build scripts. The server bundle is built with esbuild to `dist/server/index.js` (CommonJS, as Devvit requires). |

## One-time setup (on your own machine)

The Devvit CLI needs a browser login, so run these locally, not from a
server.

```sh
cd devvit
npm install
npx devvit login             # opens reddit.com; the account that owns the app
npm run build
npx devvit upload            # creates/updates the private app and a playtest subreddit
npx devvit playtest          # installs it on the playtest subreddit and streams logs
```

`devvit upload` only works once the app name in `devvit.json`
(`local-news-reader-2`) matches the app you created at
<https://developers.reddit.com>. If you created it under a different name,
change `name` to match.

### Settings

Settings are global to the app and can only be set after the first install
(playtest counts):

```sh
npx devvit settings set ingestSecret   # same value as INGEST_SECRET in the server's .env
npx devvit settings set ingestUrl      # optional; defaults to https://local-news-reader.noshado.ws/ingest/reddit
npx devvit settings set subreddits     # optional; defaults to longislandcity
```

Pick the secret with something like `openssl rand -hex 32`, put it in the
server's `.env` as `INGEST_SECRET=...`, restart the server, then set the same
value here. The secret never goes in this repo.

### Getting the fetch approved

The only outbound call the app makes is the POST to the ingest URL. Devvit only
lets apps `fetch()` domains Reddit has approved for that app, so:

1. `permissions.http.domains` in `devvit.json` lists
   `local-news-reader.noshado.ws`. Uploading or playtesting the app submits
   that domain for review, which Reddit says takes 1–2 business days.
2. Apps that use `fetch` must link a Terms of Use and a Privacy Policy in the
   app details form at `https://developers.reddit.com/apps/local-news-reader-2`.
   The server hosts both:
   - <https://local-news-reader.noshado.ws/devvit/terms.html>
   - <https://local-news-reader.noshado.ws/devvit/privacy.html>

Until the domain is approved the sync logs
`posting to ingest URL failed: ...` and the server keeps using its other
Reddit sources, so nothing breaks in the meantime. Approved domains show up at
`https://developers.reddit.com/apps/local-news-reader-2/developer-settings`.

### Installing on r/longislandcity

The app reads whatever subreddits the `subreddits` setting names, but a
Devvit app has to be *installed* somewhere to run its cron, and only a
moderator can install it. Two options:

- You moderate r/longislandcity: `npx devvit install r/longislandcity`.
- You don't: leave it installed on the playtest subreddit (or any small
  subreddit you moderate). The cron runs there and reads r/longislandcity's
  public posts regardless of where the app is installed.

### Submitting for review

`fetch` only works for apps that have passed Reddit's app review, even when
the app is only installed on your own subreddit. Once the terms and privacy
links are in the app details form:

```sh
npx devvit publish           # unlisted by default; do not pass --public
```

Progress shows under the Review Status tab of the app's page on
<https://developers.reddit.com>, and Reddit emails when it is approved. Every
later code change needs another `npx devvit publish`.

## Day to day

- `npx devvit logs <subreddit>` streams the app's logs. Each sync logs
  `[sync] r/longislandcity: N posts` and either
  `[sync] posted {...} to local-news-reader.noshado.ws` or the error.
- The server logs `[reddit] ingested r/longislandcity: N` when a batch arrives
  and `[reddit] r/longislandcity via devvit: N posts` when it serves from it.
  If it logs `last ingested batch is Nh old; the Devvit app may have stopped`,
  check the app's logs.
- After changing the code: `npm run build && npx devvit upload` (or run
  `npm run playtest`, which rebuilds and reinstalls on save).
