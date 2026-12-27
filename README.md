# Local News Reader

Identifier: local-news-reader

Created: Wed 25 Feb 2026 11:43:05 PM EST

## Environment

Copy these into a local `.env` (gitignored):

| Variable | Required | Purpose |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | optional | Translating the feed into the reader's phone language, and geocoding intersections, via Claude. Without it the feed is served in English and geocoding falls back to NYC GeoSearch. |
| `TRANSLATION_MODEL` | optional | Claude model used for feed translation. Defaults to `claude-opus-5-6`. |
| `CARTO_API_KEY` | recommended | CARTO basemap tiles. Without it CARTO returns tiles stamped "API KEY REQUIRED". Free key at <https://carto.com/basemaps/apikey>. |
| `INGEST_SECRET` | recommended | Shared secret the Devvit sync app sends with each batch of Reddit posts (see below). Without it `/ingest/reddit` rejects everything. |
| `REDDIT_CLIENT_ID` | optional | Reddit Data API credentials, used when no fresh Devvit batch is available (see below). Reddit currently gates new API apps, so these may not be obtainable. |
| `REDDIT_CLIENT_SECRET` | optional | Goes with `REDDIT_CLIENT_ID`. |
| `REDDIT_USER_AGENT` | optional | User-Agent sent to Reddit. Defaults to `web:local-news-reader:1.0 (local Queens news reader)`; Reddit asks that it be unique and descriptive, ideally naming your Reddit username. |

Map tiles are fetched server-side through `/map-tiles/:z/:x/:y`, so `CARTO_API_KEY`
is never included in the HTML sent to the browser.

## Reddit

Reddit shut down its RSS feeds in November 2026 and blocks anonymous
server-side reads of its listings, so r/longislandcity is read by a small
app that runs on Reddit's own Developer Platform (Devvit) and pushes posts
to this server. The app lives in [`devvit/`](devvit/README.md), which has the
setup steps. In short: it reads the newest posts every 15 minutes and POSTs
them to `/ingest/reddit` with the `X-Ingest-Secret` header; the server keeps
the batch in `reddit-ingest.json` (gitignored) and serves the Reddit tab from
it. A new batch shows up in the feed on the next request.

When there is no batch less than three hours old, the server falls back, in
order, to Reddit's official Data API (if `REDDIT_CLIENT_ID` /
`REDDIT_CLIENT_SECRET` are set), the Arctic Shift archive
(<https://arctic-shift.photon-reddit.com>, a volunteer-run mirror that has
stalled for days before), and finally the stale batch. It logs which source it
used and warns whenever the newest post it has is more than two days old or
the last batch is older than three hours, since stale data otherwise looks
fine.

The Devvit app needs a Terms of Use and Privacy Policy link; the server hosts
them at `/devvit/terms.html` and `/devvit/privacy.html`.

## Translation

The app sends the phone's language (`navigator.language`) with every feed
request. English is served as scraped; anything else has each post's title and
excerpt translated with Claude before the response goes out. Translations are
cached on disk in `translation-cache.json` (gitignored) keyed by language and
source text, so a string is only ever sent to Claude once. The feed itself is
still assembled fresh on every request, so new posts always appear; they just
cost one translation call the first time someone in that language loads them.
