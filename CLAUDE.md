# CLAUDE.md - indiekit-endpoint-podroll

## Package Overview

`@rmdes/indiekit-endpoint-podroll` is a podcast aggregation plugin for Indiekit. It reads episodes from the RSS feed of each podcast in an OPML list, or from a FreshRSS instance when `episodesUrl` is set (via its Google Reader API), caches them in the database, and publishes JSON Feed, OPML and JSON APIs for displaying a podcast roll page with episode listings and OPML sidebar on your site's frontend.

**Package Name:** `@rmdes/indiekit-endpoint-podroll`
**Type:** ESM module
**Entry Point:** `index.js`

## Core Purpose

This plugin is a **backend-only data aggregator**. It does NOT provide a frontend UI - it only provides JSON APIs that your site's frontend (Eleventy, etc.) can consume to render a podcast roll page.

Think of it as the data layer for a "blogroll, but for podcasts".

## Architecture

### Data Flow

```
┌──────────────────────────────────────────────────────────────┐
│                    BACKGROUND SYNC                           │
├──────────────────────────────────────────────────────────────┤
│ setInterval (15 min default)                                 │
│   ↓                                                           │
│ fetchOpmlSources(OPML list) → parse → podrollSources         │
│   ↓                                                           │
│ syncFeeds(feed of each podcast) → podrollEpisodes            │
│ or, with episodesUrl, fetchEpisodes(FreshRSS API)            │
└──────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────┐
│                    PUBLIC JSON APIs                          │
├──────────────────────────────────────────────────────────────┤
│ GET /podrollapi/feed.json → episodes, JSON Feed 1.1          │
│ GET /podrollapi/subscriptions.opml → podcasts, OPML          │
│ GET /podrollapi/api/episodes → JSON list                     │
│ GET /podrollapi/api/episodes/:id → Single episode JSON       │
│ GET /podrollapi/api/sources → OPML parsed as JSON            │
│ GET /podrollapi/api/status → Sync health and counts          │
└──────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────┐
│                    ADMIN UI (protected)                      │
├──────────────────────────────────────────────────────────────┤
│ GET /podrollapi/ → Podcasts, with filters and search         │
│ GET, POST /podrollapi/podcasts… → Add, edit, hide, remove    │
│ GET /podrollapi/sources → FreshRSS, import, stats            │
│ POST /podrollapi/import → Import an OPML file                │
│ POST /podrollapi/sync → Trigger sync now                     │
│ POST /podrollapi/clear-resync → Replace stored episodes      │
│ POST /podrollapi/settings → Save list and FreshRSS URLs      │
└──────────────────────────────────────────────────────────────┘
```

### Frontend Integration Pattern

Your Eleventy site (or other frontend) fetches the JSON APIs client-side and renders the podcast roll:

```javascript
// In your frontend JavaScript
const response = await fetch('/podrollapi/api/episodes?limit=20');
const { items, hasMore } = await response.json();

// Render episodes
items.forEach(episode => {
  const audio = document.createElement('audio');
  audio.src = episode.enclosure.url;
  // ... render episode card
});

// Fetch sidebar
const sourcesResponse = await fetch('/podrollapi/api/sources');
const { items: sources, categories } = await sourcesResponse.json();
// ... render OPML sidebar
```

## Two sources of episodes

- **No `episodesUrl`** (`lib/feeds.js`): sources are synced first, then each feed is
  read, 4 at a time, with ETag/Last-Modified. Episodes carry `via: "feed"`. Those of
  podcasts no longer listed, and the oldest over `maxEpisodes`, are deleted.
- **`episodesUrl` set** (`syncEpisodes` in `lib/sync.js`): FreshRSS supplies the
  episodes, which have no `via` and are never pruned. Never delete an episode
  without matching `via: "feed"`: rmendes.net holds thousands from FreshRSS.

New public consumers use `feed.json` and `subscriptions.opml` (`lib/open-formats.js`).
`/api/*` stays for indiekit-eleventy-theme.

Use only Indiekit's [Collection API](https://getindiekit.com/api/add-collection), so
that SQLite works too, and only the part the MongoDB driver shares, so that
Beta 32 does: `replaceOne` with `upsert`, not `updateOne`; no `skip`, `$nin`,
`$regex` or `$contains`. The test database throws on anything else.

Do not test for a database in `init()`: Indiekit opens it after plug-ins are
initialised. `startSync` looks it up each time it runs.

## Collections

On MongoDB documents also have an `_id`. The plugin does not use it.

### `podrollEpisodes`

Stores podcast episodes.

```javascript
{
  id: "tag:google.com,2005:reader/item/...", // FreshRSS ID, or one made from the feed
  guid: "https://podcast.example/ep123",      // Episode GUID
  title: "Episode 42: The Answer",
  url: "https://podcast.example/ep123",       // Episode page URL
  published: "2026-02-13T12:00:00.000Z",      // ISO string
  content: "<p>Episode description HTML</p>",
  author: "Author Name",
  enclosure: {
    url: "https://cdn.example/ep42.mp3",      // Audio file URL
    type: "audio/mpeg",
    length: 45678901                           // Bytes
  },
  origin: {
    streamId: "feed/123",
    title: "The Example Podcast",
    htmlUrl: "https://podcast.example",
    feedUrl: "https://podcast.example/feed.xml"
  },
  categories: ["Technology", "Science"],
  fetchedAt: "2026-02-13T14:30:00.000Z"
}
```

**Key Fields:**
- `id`: unique ID (used for deduplication)
- `via`: `"feed"` when read from the podcast's feed, absent when from FreshRSS
- `enclosure.url`: The actual audio file - THIS IS WHAT AUDIO PLAYERS NEED
- `origin`: Metadata about the podcast source

### `podrollSources`

Stores the podcasts on the OPML list (for sidebar).

```javascript
{
  title: "The Example Podcast",
  xmlUrl: "https://podcast.example/feed.xml",
  htmlUrl: "https://podcast.example",
  type: "rss",
  category: "Technology",                     // From OPML category
  order: 0,                                   // Original OPML order
  fetchedAt: "2026-02-13T14:30:00.000Z"
}
```

**Purpose:** Render a sidebar of subscribed podcasts (like a blogroll). Category grouping is optional.

**Replacement Strategy:** This collection is **cleared and re-populated** on every sync (unlike episodes which are upserted).

### `podrollMeta`

Stores sync metadata and user settings.

```javascript
// Sync metadata (auto-created by sync process)
{
  key: "lastEpisodesSync",
  timestamp: "2026-02-13T14:30:00.000Z",
  episodeCount: 200,
  inserted: 15
}

{
  key: "lastSourcesSync",
  timestamp: "2026-02-13T14:30:00.000Z",
  sourceCount: 70
}

// User settings (saved from admin UI)
{
  key: "settings",
  episodesUrl: "https://freshrss.example/api/query.php?user=USER&t=TOKEN&f=greader",
  opmlUrl: "https://freshrss.example/api/query.php?user=USER&t=TOKEN&f=opml",
  updatedAt: "2026-02-13T14:00:00.000Z"
}
```

**Settings Override:** If `settings` document exists, its URLs override the plugin config (env vars). This allows changing FreshRSS URLs via admin UI without restarting Indiekit.

## Key Files and Modules

### Core Entry Point

**`index.js`**
- Exports `PodrollEndpoint` class
- Defines protected routes (admin dashboard, settings, sync)
- Defines public routes (JSON APIs)
- Adds collections
- Starts background sync on `init()`
- Stores config and database getter in `application` for controller access

### Controllers

**`lib/controllers/dashboard.js`**
- `get()` - Render admin dashboard with stats and config form
- `saveSettings()` - Save the list and FreshRSS URLs to `podrollMeta.settings`
- `sync()` - Trigger manual sync now (redirects back to dashboard)
- `clearResync()` - Delete all episodes/sources, then sync (preserves settings)
- `status()` - Public API for sync health and counts

**Settings Override Pattern:**
```javascript
// Settings from DB override env var config
const settings = await db.collection("podrollMeta").findOne({ key: "settings" });
const effectiveUrls = {
  episodesUrl: settings?.episodesUrl || config.episodesUrl,
  opmlUrl: settings?.opmlUrl || config.opmlUrl,
};
```

**`lib/controllers/episodes.js`**
- `list()` - GET /api/episodes - Paginated episode list
  - Query params: `limit` (max 200), `offset`, `source` (filter by podcast title)
  - Returns: `{ items, total, limit, offset, hasMore }`
- `get()` - GET /api/episodes/:id - Single episode by ID

**`lib/controllers/sources.js`**
- `list()` - GET /api/sources - List podcast sources from OPML
  - Query params: `category` (filter by category)
  - Returns: `{ items, total, categories }`

### Sync Logic

**`lib/sync.js`**

Core sync functions and background scheduler.

**`runSync(db, options)`**
- With `episodesUrl`: runs `syncEpisodes()` and `syncSources()` in parallel
- Without: runs `syncSources()`, then `syncFeeds()` (`lib/feeds.js`)
- Returns combined results with timestamp

**`syncEpisodes(db, options)`** (FreshRSS only)
1. Fetch episodes from FreshRSS greader API
2. Transform FreshRSS format to plugin schema
3. Upsert episodes (by `id` field)
4. Update `podrollMeta.lastEpisodesSync` with stats
5. Return `{ success, total, inserted }`

**`syncSources(db, options)`**
1. Fetch the OPML list, or read the uploaded one
2. Parse XML with `xml2js`
3. Extract `<outline>` elements (handles nested categories)
4. **Delete all existing sources** (`deleteMany({})`)
5. Insert fresh sources with `order` field (preserves OPML order)
6. Update `podrollMeta.lastSourcesSync`
7. Return `{ success, total }`

**`startSync(Indiekit, options)`**
- Starts background sync:
  - Initial sync after 5 seconds
  - Periodic sync every `syncInterval` (default 15 minutes)
- `runSync()` takes turns: one sync at a time, and reads the saved settings (`getOptions()`) when its turn comes
- `startAgain()` fetches first, and only deletes the episodes it replaced
- What went wrong is kept in `podrollMeta`, key `lastSync`, for the dashboard

### Data Transformation

**`transformEpisode(item)`**

Converts FreshRSS greader API format to plugin schema:

```javascript
// Input: FreshRSS item
{
  "frss:id": "tag:google.com,2005:reader/item/...",
  "title": "Episode Title",
  "published": 1707826800,               // Unix timestamp
  "enclosure": [{
    "href": "https://cdn.example/ep.mp3",
    "type": "audio/mpeg",
    "length": "45678901"
  }],
  "origin": {
    "streamId": "feed/123",
    "title": "Podcast Name",
    "htmlUrl": "https://podcast.example",
    "feedUrl": "https://feed.example/rss"
  },
  // ... more fields
}

// Output: Plugin schema
{
  id: "tag:google.com,2005:reader/item/...",
  title: "Episode Title",
  published: "2026-02-13T12:00:00.000Z",  // ISO string
  enclosure: {
    url: "https://cdn.example/ep.mp3",     // Decoded HTML entities
    type: "audio/mpeg",
    length: 45678901                       // Parsed as int
  },
  origin: { ... },
  fetchedAt: "2026-02-13T14:30:00.000Z"
}
```

**`decodeHtmlEntities(str)`**

FreshRSS returns XML-encoded URLs (e.g., `&amp;` → `&`). This function decodes them so audio URLs work correctly.

### OPML Parsing

**`fetchOpmlSources(url, timeout)`**

Parses an OPML list:

```xml
<opml version="2.0">
  <body>
    <outline text="Technology" title="Technology">
      <outline text="Podcast A" xmlUrl="https://a.example/feed" htmlUrl="https://a.example" type="rss"/>
      <outline text="Podcast B" xmlUrl="https://b.example/feed" htmlUrl="https://b.example" type="rss"/>
    </outline>
    <outline text="Uncategorized Feed" xmlUrl="https://c.example/feed" type="rss"/>
  </body>
</opml>
```

Extracts:
- Top-level `<outline>` with children → category + feeds
- Top-level `<outline>` with `xmlUrl` → uncategorized feed

Returns array of sources with `category` field.

## Configuration

```javascript
export default {
  plugins: ["@rmdes/indiekit-endpoint-podroll"],
  "@rmdes/indiekit-endpoint-podroll": {
    opmlUrl: "https://example.com/podcasts.opml",
  },
};
```

### FreshRSS API URLs

Only when episodes come from FreshRSS.

**Episodes URL** (greader API):
```
https://YOUR-FRESHRSS/api/query.php?user=USERNAME&t=TOKEN&f=greader
```

**OPML URL**:
```
https://YOUR-FRESHRSS/api/query.php?user=USERNAME&t=TOKEN&f=opml
```

Get your token from FreshRSS: **Settings → API Management → Create new token**

### Config Options

| Option | Default | Description |
|--------|---------|-------------|
| `opmlUrl` | "" | Address of an OPML list of podcasts |
| `opmlUpload` | "" | OPML list as text, used instead of `opmlUrl` |
| `episodesUrl` | "" | FreshRSS greader API URL with auth (optional) |
| `syncInterval` | 900000 | Sync interval in ms (15 min) |
| `maxEpisodes` | 200 | Episodes to keep; with FreshRSS, episodes to store at each sync |
| `fetchCount` | 200 | Items to request from FreshRSS (nb parameter) |
| `fetchTimeout` | 15000 | HTTP fetch timeout (ms) |
| `mountPath` | "/podrollapi" | Base path for all routes |

**Note:** FreshRSS's default `nb` parameter is 20, which misses most episodes. The plugin appends `nb=fetchCount` to the URL to request more items.

## Routes

### Public (no auth required)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/podrollapi/api/episodes` | List episodes (paginated) |
| GET | `/podrollapi/api/episodes/:id` | Single episode by ID |
| GET | `/podrollapi/api/sources` | List podcast sources (OPML) |
| GET | `/podrollapi/api/status` | Sync health and counts |

### Protected (require auth)

| Method | Path | Description |
|--------|------|-------------|
| GET | `/podrollapi/` | Admin dashboard |
| POST | `/podrollapi/settings` | Save list and FreshRSS URLs |
| POST | `/podrollapi/sync` | Trigger manual sync |
| POST | `/podrollapi/clear-resync` | Fetch, then replace the stored episodes |

## API Response Schemas

### Episodes List

```json
{
  "items": [
    {
      "id": "tag:google.com,2005:reader/item/abc123",
      "title": "Episode 42: The Answer",
      "url": "https://podcast.example/ep42",
      "published": "2026-02-13T12:00:00.000Z",
      "content": "<p>Episode description HTML</p>",
      "author": "Author Name",
      "enclosure": {
        "url": "https://cdn.example/ep42.mp3",
        "type": "audio/mpeg",
        "length": 45678901
      },
      "podcast": {
        "title": "The Example Podcast",
        "url": "https://podcast.example",
        "feedUrl": "https://podcast.example/feed.xml"
      }
    }
  ],
  "total": 200,
  "limit": 50,
  "offset": 0,
  "hasMore": true
}
```

### Single Episode

Same as list item, plus `categories` array:

```json
{
  "id": "...",
  "title": "...",
  "categories": ["Technology", "Science"],
  // ... other fields
}
```

### Sources List

```json
{
  "items": [
    {
      "title": "The Example Podcast",
      "xmlUrl": "https://podcast.example/feed.xml",
      "htmlUrl": "https://podcast.example",
      "category": "Technology"
    }
  ],
  "total": 70,
  "categories": ["Technology", "Culture", "Politics"]
}
```

### Status

```json
{
  "status": "ok",
  "episodes": {
    "count": 200,
    "lastSync": "2026-02-13T14:30:00.000Z"
  },
  "sources": {
    "count": 70,
    "lastSync": "2026-02-13T14:30:00.000Z"
  }
}
```

## Frontend Integration Examples

### Vanilla JavaScript

```javascript
// Fetch episodes
async function loadEpisodes() {
  const response = await fetch('/podrollapi/api/episodes?limit=20');
  const { items, hasMore } = await response.json();

  items.forEach(episode => {
    console.log(episode.title);
    console.log(episode.enclosure.url); // Audio file URL
  });
}

// Fetch sources for sidebar
async function loadSources() {
  const response = await fetch('/podrollapi/api/sources');
  const { items, categories } = await response.json();

  // Group by category
  const grouped = {};
  items.forEach(source => {
    const cat = source.category || 'Uncategorized';
    grouped[cat] = grouped[cat] || [];
    grouped[cat].push(source);
  });
}
```

### Eleventy (11ty) Data File

```javascript
// _data/podroll.js
module.exports = async function() {
  const response = await fetch('https://your-site.example/podrollapi/api/episodes?limit=50');
  const data = await response.json();
  return data;
};
```

```njk
{# podroll.njk #}
{% for episode in podroll.items %}
  <article class="episode">
    <h2>{{ episode.title }}</h2>
    <p>{{ episode.content | striptags | truncate(200) }}</p>
    <audio controls src="{{ episode.enclosure.url }}"></audio>
    <small>from {{ episode.podcast.title }}</small>
  </article>
{% endfor %}
```

## Admin Dashboard

The protected admin UI (`/podrollapi/`) shows:

- **Stats**: Episode count, source count, last sync times
- **Settings Form**: Edit the list and FreshRSS URLs (overrides env vars)
- **Manual Sync Button**: Trigger sync immediately
- **Clear & Re-Sync Button**: Fetch everything, then delete the episodes it replaced

**Settings Persistence:** URLs saved via the dashboard are stored in `podrollMeta.settings` and override the env var config. This allows changing URLs without restarting the server.

**Flash Messages:** The dashboard uses Indiekit's native notification banner for success/error messages after sync operations.

## Known Gotchas

### Date Handling

**Rule:** All dates are stored and returned as ISO 8601 strings.

```javascript
// CORRECT
published: new Date(timestamp).toISOString()

// WRONG (causes Nunjucks | date filter to crash)
published: new Date(timestamp)
```

Dashboard templates use `{% if lastSync %}{{ lastSync | date("PPp") }}{% endif %}` which requires ISO strings.

### FreshRSS Item Count

FreshRSS's greader API defaults to returning only 20 items. The plugin appends `nb=fetchCount` to the URL to request more. Default `fetchCount` is 200.

If you have more than 200 subscribed podcasts with recent episodes, increase `fetchCount`:

```javascript
"@rmdes/indiekit-endpoint-podroll": {
  fetchCount: 500,
  maxEpisodes: 500,
}
```

### Who is in charge of a podcast

`podrollSources` has one document for each feed address (`lib/podcasts.js`). `from` is `list` for podcasts at `opmlUrl` (FreshRSS), which follow that list, and `own` for those added or imported in Indiekit. An own podcast that turns up on the list keeps its own name, website and category in `own`, and gets them back when it leaves. Documents are updated in place: a website can build during a sync, and must never find an empty collection.

Episodes of `list` podcasts come from FreshRSS when `episodesUrl` is set. All others are read from their feed, and marked `via: "feed"`: only those are ever trimmed.

`hidden` is on the podcast and copied to its episodes, so that public queries can leave them out (`VISIBLE`). FreshRSS keeps the address a podcast had when an episode came out, so episodes of `list` podcasts are matched by address or name (`episodesOf`).

An uploaded file kept in the settings by versions before 1.3.0 is imported into the own list at the first sync, and then removed.

### Artwork and length

`parseFeed()` reads `image` and `duration` (seconds) for each episode, and `setImage()` keeps the picture of the podcast. Public data falls back from the first to the second (`getArtwork()`). `image: null` means that a feed has none; a podcast without the property is from before 1.4.0, and its feed is read in full once, whatever its `ETag`.

FreshRSS supplies neither. `syncArtwork()` reads the feed of five of its podcasts at each sync, and each again after 30 days.

### HTML Entity Encoding

FreshRSS returns XML-encoded URLs (e.g., `https://example.com?foo=bar&amp;baz=qux`). The plugin decodes these with `decodeHtmlEntities()` so audio players can fetch the files correctly.

### Sync Timing

- **Initial sync**: 5 seconds after server start
- **Periodic sync**: Every `syncInterval` (default 15 minutes)
- **Manual sync**: Via dashboard or POST to `/sync`

Sync runs in background - it does NOT block server startup.

### Episode Deduplication

Episodes are deduplicated by `id`: FreshRSS's `frss:id` field, or an ID made from the feed. If it changes, it will be added as a new episode.

### Max Episodes Limit

- **Feeds:** the newest `maxEpisodes` are kept, at most 10 per podcast.
- **FreshRSS:** the first `maxEpisodes` items are stored at each sync, after fetching `fetchCount`. Older ones stay until "Clear & Re-Sync".

## Common Issues

**Q: Episodes not syncing?**
- Check a list of podcasts is set, and that their feeds answer
- With FreshRSS: check the API URL is correct and includes the auth token, and that podcasts are subscribed (not just RSS blogs)
- Check Indiekit logs for `[Podroll]`
- Try "Clear & Re-Sync" from dashboard

**Q: Audio files not playing?**
- Check `enclosure.url` in JSON response - is it a valid audio file?
- Test URL directly in browser
- Check if URL has HTML entities (should be decoded automatically)

**Q: Sources list is empty?**
- Check `opmlUrl` is set, or a list uploaded
- The address must be public or include an auth token

**Q: Old episodes disappearing?**
- Without FreshRSS, only the newest `maxEpisodes` are kept - default is 200
- Increase if you need more history

**Q: Sync not running?**
- Background sync requires a list of podcasts, or `episodesUrl`
- Check logs for `[Podroll] Background sync started`
- A database must be available

**Q: Dashboard settings not saving?**
- Check the database connection
- Check browser console for errors
- Settings are stored in `podrollMeta.settings`

## Integration with Eleventy Theme

The Eleventy theme (`indiekit-eleventy-theme`) has a `/podroll` page that fetches these JSON APIs client-side and renders:
- Episode cards with audio players
- OPML sidebar with category grouping
- Pagination controls

See the theme's `podroll.njk` and `assets/scripts/podroll.js` for reference implementation.

## Dependencies

**Core:**
- `express` - Routing
- `xml2js` - OPML parsing
- `sanitize-html` - XSS prevention in episode content

**Indiekit:**
- `@indiekit/error` - Error handling

**Peer:**
- `@indiekit/indiekit` >= 1.0.0-beta.25

## Testing and Debugging

**Check sync status:**
```bash
curl https://your-site.example/podrollapi/api/status
```

**Force sync:**
```bash
curl -X POST https://your-site.example/podrollapi/sync \
  -H "Cookie: session=YOUR_SESSION"
```

**Inspect the database (MongoDB):**
```javascript
db.podrollEpisodes.find().sort({ published: -1 }).limit(5)
db.podrollSources.find()
db.podrollMeta.find()
```

**Check FreshRSS API:**
```bash
# Test greader API
curl "https://freshrss.example/api/query.php?user=USER&t=TOKEN&f=greader&nb=10"

# Test OPML export
curl "https://freshrss.example/api/query.php?user=USER&t=TOKEN&f=opml"
```


## Future Improvements

- Episode search API (full-text search on titles/content)
- Filter by date range
- Per-podcast episode lists (filter by `origin.title`)
- Mark-played state (requires user accounts)
- Audio player embed codes
- Pagination with cursor-based paging (currently offset-based)
