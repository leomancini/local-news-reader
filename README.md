# Local News Reader

Identifier: local-news-reader

Created: Wed 25 Feb 2026 11:43:05 PM EST

## Environment

Copy these into a local `.env` (gitignored):

| Variable | Required | Purpose |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | optional | Translating the feed into the reader's phone language, and geocoding intersections, via Claude. Without it the feed is served in English and geocoding falls back to NYC GeoSearch. |
| `TRANSLATION_MODEL` | optional | Claude model used for feed translation. Defaults to `claude-opus-5`. |
| `CARTO_API_KEY` | recommended | CARTO basemap tiles. Without it CARTO returns tiles stamped "API KEY REQUIRED". Free key at <https://carto.com/basemaps/apikey>. |
| `REDDIT_CLIENT_ID` | recommended | Reddit Data API credentials for the Long Island City Reddit tab (see below). Without them Reddit posts come from the Arctic Shift archive only. |
| `REDDIT_CLIENT_SECRET` | recommended | Goes with `REDDIT_CLIENT_ID`. |
| `REDDIT_USER_AGENT` | optional | User-Agent sent to Reddit. Defaults to `web:local-news-reader:1.0 (local Queens news reader)`; Reddit asks that it be unique and descriptive, ideally naming your Reddit username. |

Map tiles are fetched server-side through `/map-tiles/:z/:x/:y`, so `CARTO_API_KEY`
is never included in the HTML sent to the browser.

## Reddit

Reddit shut down its RSS feeds in November 2026 and blocks anonymous
server-side reads of its listings, so r/longislandcity is read through
Reddit's official Data API. Register a **script** app at
<https://www.reddit.com/prefs/apps> (any name and redirect URI; the redirect is
never used), then put its client id (the string under the app name) and secret
in `.env` as `REDDIT_CLIENT_ID` and `REDDIT_CLIENT_SECRET`. The server gets an
application-only token with the `client_credentials` grant and fetches
`/r/longislandcity/new` once an hour, well inside the free tier.

If the credentials are missing or the API call fails, the server falls back to
the Arctic Shift archive (<https://arctic-shift.photon-reddit.com>). Arctic
Shift is a volunteer-run mirror and has stalled for days before, so the server
logs a warning whenever the newest Reddit post it got is more than two days
old.

## Translation

The app sends the phone's language (`navigator.language`) with every feed
request. English is served as scraped; anything else has each post's title and
excerpt translated with Claude before the response goes out. Translations are
cached on disk in `translation-cache.json` (gitignored) keyed by language and
source text, so a string is only ever sent to Claude once. The feed itself is
still assembled fresh on every request, so new posts always appear; they just
cost one translation call the first time someone in that language loads them.
