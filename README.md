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

Then open **Podroll** in Indiekit. It has one list of podcasts, filled in two ways. Use one of them, or both together.

### Follow podcasts from FreshRSS

If you use [FreshRSS](https://freshrss.org), keep subscribing and unsubscribing there. At every sync, the plug-in takes over your subscriptions and their new episodes: a podcast you add in FreshRSS appears by itself, and one you remove leaves the list.

In FreshRSS, make a [user query](https://freshrss.github.io/FreshRSS/en/users/user_queries.html) for your podcasts, for example for the category they are in, and share it. That gives you the two addresses to fill in under **Sources**: one ending with `f=opml`, for the subscriptions, and one ending with `f=greader`, for the episodes.

The address of any other OPML list works too: fill in the address of the subscriptions, and leave the one of the episodes empty. Episodes are then read from the feed of each podcast.

### Use a list of your own

Choose **Add a podcast** and give the address of its feed or its website. Or export your subscriptions from your podcast app as an OPML file, and import it under **Sources**. The plug-in reads the feed of each podcast itself. No other software is needed.

A file is imported once: it adds the podcasts you don't have yet, and changes nothing about the others.

### Manage your podcasts

The list shows the episodes of each podcast, the latest one, and the error when its feed could not be read. You can filter and search it.

- **Refresh** reads a feed now, **Edit** changes the name, website or category, and **Remove** deletes a podcast and its episodes. These are for your own list: what comes from FreshRSS is managed there.
- **Hide** leaves any podcast and its episodes out of everything the plug-in publishes.

A podcast that is in both is listed once, and FreshRSS is in charge of it. When it leaves FreshRSS, it is on your own list again, the way you had it.

### Syncing

The plug-in syncs when you save or import, every 15 minutes, and when you choose **Sync Now**. A podcast that could not be read keeps the episodes it had.

**Clear & Re-sync**, under **Sources**, replaces the stored episodes with those that can be fetched now. FreshRSS and podcast feeds only have recent ones, so older episodes are lost. Nothing is deleted when fetching fails.

The list and its feed addresses are public. Hide private feeds, such as a paid subscription with a personal address, or leave them out.

## Options

| Option | Type | Description |
| :--- | :--- | :--- |
| `mountPath` | `string` | Path to the admin page and the data. _Optional_, defaults to `/podrollapi`. |
| `opmlUrl` | `string` | Address of an OPML list of podcasts, from FreshRSS or elsewhere. _Optional_, can be set in Indiekit. |
| `episodesUrl` | `string` | FreshRSS greader API address (`…/api/query.php?user=USER&t=TOKEN&f=greader`). _Optional_, can be set in Indiekit. When set, episodes of the podcasts at `opmlUrl` come from FreshRSS and not from their feeds. |
| `syncInterval` | `number` | Milliseconds between updates. _Optional_, defaults to `900000` (15 minutes). |
| `maxEpisodes` | `number` | How many episodes to keep of those read from feeds, at most 10 per podcast, and how many to take from FreshRSS at each update. _Optional_, defaults to `200`. |
| `fetchCount` | `number` | How many episodes to ask FreshRSS for. _Optional_, defaults to `200`. |
| `fetchTimeout` | `number` | Milliseconds to wait for an address to answer. _Optional_, defaults to `15000`. |

After you stop using FreshRSS, the episodes it supplied stay. Choose **Clear & Re-sync** to start again from the feeds.

## Data

| Address | Format |
| :--- | :--- |
| `/podrollapi/feed.json` | Latest episodes as [JSON Feed](https://jsonfeed.org). The podcast is the author, the audio file an attachment with its length. `image` is the picture of the episode, or of its podcast. `?limit=` sets how many, 50 by default and at most 200. |
| `/podrollapi/subscriptions.opml` | The podcasts, as [OPML](https://opml.org). |

HTML from podcast feeds is cleaned in `feed.json`, so `content_html` can be shown as it is.

Not every podcast gives artwork or lengths. FreshRSS passes on neither: for its podcasts, the plug-in reads the artwork from their feeds, a few at each sync, and lengths are missing.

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
      "image": "https://podcast.example/artwork.jpg",
      "duration": 3723,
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
      "category": "Technology",
      "image": "https://podcast.example/artwork.jpg"
    }
  ],
  "total": 70,
  "categories": ["Technology", "Culture", "Politics"]
}
```

## License

MIT
