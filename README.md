# @rmdes/indiekit-endpoint-podroll

A podroll for [Indiekit](https://getindiekit.com): the podcasts you follow, and their latest episodes, published as data any website can use.

The plug-in collects and publishes. It does not add a page to your website: your theme does that, whatever it is built with. See [Show it on your website](#show-it-on-your-website).

## Installation

`npm install @rmdes/indiekit-endpoint-podroll`

Requires a database. Any of Indiekit’s database adapters works.

## Usage

Add `@rmdes/indiekit-endpoint-podroll` to your list of plug-ins, specifying options as required:

```json
{
  "plugins": ["@rmdes/indiekit-endpoint-podroll"],
  "@rmdes/indiekit-endpoint-podroll": {
    "syncInterval": 3600000
  }
}
```

Then open **Podroll** in Indiekit and give it your list of podcasts, as an OPML file or the address of one. Most podcast apps can export it. Episodes are read from the feed of each podcast.

If you follow your podcasts in [FreshRSS](https://freshrss.org), you can give its API address instead, and episodes are read from there.

The list and its feed addresses are public. Leave out private feeds, such as a paid subscription with a personal address.

## Options

| Option | Type | Description |
| :--- | :--- | :--- |
| `mountPath` | `string` | Path to the admin page and the data. _Optional_, defaults to `/podrollapi`. |
| `opmlUrl` | `string` | Address of an OPML list of podcasts. _Optional_, can be set in Indiekit. |
| `episodesUrl` | `string` | FreshRSS greader API address (`…/api/query.php?user=USER&t=TOKEN&f=greader`). _Optional_, can be set in Indiekit. When set, episodes come from FreshRSS and not from each podcast's feed. |
| `syncInterval` | `number` | Milliseconds between updates. _Optional_, defaults to `900000` (15 minutes). |
| `maxEpisodes` | `number` | Without FreshRSS: how many episodes to keep, at most 10 per podcast. With FreshRSS: how many to store at each update. _Optional_, defaults to `200`. |
| `fetchCount` | `number` | How many episodes to ask FreshRSS for. _Optional_, defaults to `200`. |
| `fetchTimeout` | `number` | Milliseconds to wait for an address to answer. _Optional_, defaults to `15000`. |

After you stop using FreshRSS, the episodes it supplied stay. Choose **Clear & Re-sync** to start again from the feeds.

## Data

| Address | Format |
| :--- | :--- |
| `/podrollapi/feed.json` | Latest episodes as [JSON Feed](https://jsonfeed.org). The podcast is the author, the audio file an attachment. `?limit=` sets how many, 50 by default and at most 200. |
| `/podrollapi/subscriptions.opml` | The podcasts, as [OPML](https://opml.org). |

HTML from podcast feeds is cleaned in `feed.json`, so `content_html` can be shown as it is.

## Show it on your website

Read `feed.json` when your site builds, and rebuild it on a schedule: a new episode does not trigger a build the way a new post does. Replace `https://indiekit.example` with the address of your Indiekit server.

### Eleventy

`_data/podroll.js`:

```js
export default async function () {
  const response = await fetch("https://indiekit.example/podrollapi/feed.json");
  if (!response.ok) throw new Error(`Podroll: ${response.status}`);
  return response.json();
}
```

`podroll.njk`, in your content directory:

```njk
---
title: Podroll
permalink: /podroll/
---
<ul>
{% for episode in podroll.items %}
  <li>
    <a href="{{ episode.url }}">{{ episode.title }}</a>, {{ episode.authors[0].name }}
    <audio controls preload="none" src="{{ episode.attachments[0].url }}"></audio>
  </li>
{% endfor %}
</ul>
```

### Hugo

`content/podroll.md`:

```md
---
title: Podroll
layout: podroll
---
```

`layouts/_default/podroll.html`:

```go-html-template
{{ define "main" }}
{{ $url := "https://indiekit.example/podrollapi/feed.json" }}
{{ with try (resources.GetRemote $url) }}
  {{ with .Err }}
    {{ errorf "Podroll: %s" . }}
  {{ else with .Value }}
    {{ $feed := . | transform.Unmarshal (dict "format" "json") }}
    <ul>
    {{ range $feed.items }}
      <li>
        <a href="{{ .url }}">{{ .title }}</a>, {{ (index .authors 0).name }}
        {{ with .attachments }}<audio controls preload="none" src="{{ (index . 0).url }}"></audio>{{ end }}
      </li>
    {{ end }}
    </ul>
  {{ else }}
    {{ errorf "Podroll: nothing at %s" $url }}
  {{ end }}
{{ end }}
{{ end }}
```

Hugo keeps what it downloads: build with `--ignoreCache`, or set `maxAge` for `getresource` under [caches](https://gohugo.io/configuration/caches/).

Hugo does not read from `localhost` or a private address by default. To try this with Indiekit on your own machine, allow its address:

```sh
HUGO_SECURITY_HTTP_URLS='^http://localhost:3000/' hugo --ignoreCache
```

### Jekyll

Jekyll cannot read an address itself. Download the file before each build:

```sh
curl -fsS https://indiekit.example/podrollapi/feed.json -o _data/podroll.json
```

`podroll.html`:

```liquid
---
title: Podroll
permalink: /podroll/
---
<ul>
{% for episode in site.data.podroll.items %}
  <li>
    <a href="{{ episode.url }}">{{ episode.title | escape }}</a>, {{ episode.authors[0].name | escape }}
    <audio controls preload="none" src="{{ episode.attachments[0].url }}"></audio>
  </li>
{% endfor %}
</ul>
```

## JSON API

An earlier, plug-in specific API, kept for themes that use it.

| Endpoint | Description |
|----------|-------------|
| `GET /podrollapi/api/episodes` | List episodes. Params: `limit`, `offset`, `source` |
| `GET /podrollapi/api/episodes/:id` | Get single episode |
| `GET /podrollapi/api/sources` | List podcasts. Params: `category` |
| `GET /podrollapi/api/status` | Sync status and counts |

### Protected (requires auth)

| Endpoint | Description |
|----------|-------------|
| `GET /podrollapi/` | Admin dashboard |
| `POST /podrollapi/sync` | Trigger manual sync |
| `POST /podrollapi/clear-resync` | Clear cache and re-sync |

## Episode Response Schema

```json
{
  "items": [
    {
      "id": "unique-episode-id",
      "title": "Episode Title",
      "url": "https://podcast.example/episode",
      "published": "2026-01-31T12:00:00.000Z",
      "content": "<p>Episode description HTML</p>",
      "author": "Author Name",
      "enclosure": {
        "url": "https://cdn.example/episode.mp3",
        "type": "audio/mpeg",
        "length": 12345678
      },
      "podcast": {
        "title": "Podcast Name",
        "url": "https://podcast.example",
        "feedUrl": "https://podcast.example/feed.xml"
      }
    }
  ],
  "total": 100,
  "limit": 50,
  "offset": 0,
  "hasMore": true
}
```

## Sources Response Schema

```json
{
  "items": [
    {
      "title": "Podcast Name",
      "xmlUrl": "https://podcast.example/feed.xml",
      "htmlUrl": "https://podcast.example",
      "category": "Technology"
    }
  ],
  "total": 70,
  "categories": ["Technology", "Culture", "Politics"]
}
```

## License

MIT
