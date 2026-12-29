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
| `REDDIT_CLIENT_ID` | optional | Reddit Data API credentials, the only source of Reddit posts (see below). Reddit currently gates new API apps, so these may not be obtainable. |
| `REDDIT_CLIENT_SECRET` | optional | Goes with `REDDIT_CLIENT_ID`. |
| `REDDIT_USER_AGENT` | optional | User-Agent sent to Reddit. Defaults to `web:local-news-reader:1.0 (local Queens news reader)`; Reddit asks that it be unique and descriptive, ideally naming your Reddit username. |

Map tiles are fetched server-side through `/map-tiles/:z/:x/:y`, so `CARTO_API_KEY`
is never included in the HTML sent to the browser.

## Reddit

Reddit shut down its RSS feeds in November 2026 and blocks anonymous
server-side reads of its listings, so r/longislandcity is read from Reddit's
official Data API, using `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET`. Without
them there are no Reddit posts and the Reddit tab is hidden. Posts are refreshed at most once an hour; if a
refresh fails, the server keeps serving the last good set it has in memory. It
warns whenever the newest post it has is more than two days old, since stale
data otherwise looks fine.

## Translation

The app sends the phone's language (`navigator.language`) with every feed
request. English is served as scraped; anything else has each post's title and
excerpt translated with Claude before the response goes out. Translations are
cached on disk in `translation-cache.json` (gitignored) keyed by language and
source text, so a string is only ever sent to Claude once. The feed itself is
still assembled fresh on every request, so new posts always appear; they just
cost one translation call the first time someone in that language loads them.
