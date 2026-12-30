import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { parseString } from "xml2js";

const parseXml = promisify(parseString);

const EPISODES_PER_FEED = 10;
const CONCURRENCY = 4;

const asArray = (value) => (value === undefined ? [] : [value].flat());

/** xml2js gives a string, or an object with `_` when the element has attributes */
const text = (value) => {
  const [first] = asArray(value);
  return String((typeof first === "object" ? first._ : first) ?? "").trim();
};

/**
 * Read the newest episodes from a podcast's RSS feed
 * ponytail: RSS 2.0 only, the format podcasts use; add Atom if one turns up
 * @param {string} xml - Feed
 * @param {object} source - Podcast, from podrollSources
 * @returns {Promise<Array>} Episodes, newest first
 */
export async function parseFeed(xml, source) {
  const result = await parseXml(xml, { explicitArray: false });
  const channel = result?.rss?.channel;
  if (!channel) throw new Error("not an RSS feed");

  return asArray(channel.item)
    .flatMap((item) => {
      const date = new Date(text(item.pubDate));
      if (Number.isNaN(date.valueOf())) return [];

      const url = text(item.link);
      const enclosure = asArray(item.enclosure)[0]?.$;
      const guid = text(item.guid) || enclosure?.url || url;

      return [
        {
          id: createHash("sha1").update(`${source.xmlUrl} ${guid}`).digest("hex"),
          guid,
          title: text(item.title) || "Untitled Episode",
          url,
          published: date.toISOString(),
          content:
            text(item["content:encoded"]) ||
            text(item.description) ||
            text(item["itunes:summary"]),
          author: text(item["itunes:author"]) || text(item.author),
          enclosure: enclosure?.url
            ? {
                url: enclosure.url,
                type: enclosure.type || "audio/mpeg",
                length: Number.parseInt(enclosure.length, 10) || 0,
              }
            : null,
          origin: {
            title: source.title,
            htmlUrl: source.htmlUrl || text(channel.link),
            feedUrl: source.xmlUrl,
          },
          categories: [],
          // Marks what this module may delete; FreshRSS episodes have no `via`
          via: "feed",
        },
      ];
    })
    .sort((a, b) => b.published.localeCompare(a.published))
    .slice(0, EPISODES_PER_FEED);
}

/**
 * Fetch one podcast and store its episodes
 * @param {object} db - Database
 * @param {object} source - Podcast, from podrollSources
 * @param {number} timeout - Fetch timeout in ms
 * @param {boolean} [isFull] - Read the feed also if it did not change
 */
async function syncFeed(db, source, timeout, isFull) {
  const meta = db.collection("podrollMeta");
  const key = `feed:${source.xmlUrl}`;
  const cached = isFull ? undefined : await meta.findOne({ key });

  // Feeds run to several megabytes: ask only for what changed
  const response = await fetch(source.xmlUrl, {
    signal: AbortSignal.timeout(timeout),
    headers: {
      "User-Agent": "Indiekit-Podroll/1.0",
      Accept: "application/rss+xml, application/xml, text/xml",
      ...(cached?.etag && { "If-None-Match": cached.etag }),
      ...(cached?.lastModified && { "If-Modified-Since": cached.lastModified }),
    },
  });
  if (response.status === 304) return;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const episodes = await parseFeed(await response.text(), source);
  const fetchedAt = new Date().toISOString();
  for (const episode of episodes) {
    await db
      .collection("podrollEpisodes")
      .replaceOne(
        { id: episode.id },
        { ...episode, fetchedAt },
        { upsert: true },
      );
  }

  await meta.replaceOne(
    { key },
    {
      key,
      type: "feed",
      feedUrl: source.xmlUrl,
      etag: response.headers.get("etag"),
      lastModified: response.headers.get("last-modified"),
    },
    { upsert: true },
  );
}

/**
 * Read episodes from the feed of every podcast in podrollSources
 * @param {object} db - Database
 * @param {object} options - Sync options
 * @param {boolean} [isFull] - Read every feed, also those that did not change
 * @returns {Promise<object>} Sync result stats
 */
export async function syncFeeds(db, { fetchTimeout, maxEpisodes }, isFull) {
  const episodes = db.collection("podrollEpisodes");
  const meta = db.collection("podrollMeta");
  const sources = await db.collection("podrollSources").find({}).toArray();

  const known = new Set(
    (await episodes.find({ via: "feed" }).toArray()).map(({ id }) => id),
  );
  const failed = [];
  const queue = [...sources];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let source = queue.shift(); source; source = queue.shift()) {
        try {
          await syncFeed(db, source, fetchTimeout, isFull);
        } catch (error) {
          failed.push({ source, error: error.message.split("\n")[0] });
          console.error(`[Podroll] ${source.xmlUrl}: ${error.message}`);
        }
      }
    }),
  );

  // Podcasts no longer followed, then the oldest episodes over the limit
  const followed = new Set(sources.map((source) => source.xmlUrl));
  const dropped = (await meta.find({ type: "feed" }).toArray())
    .map((doc) => doc.feedUrl)
    .filter((feedUrl) => !followed.has(feedUrl));
  await episodes.deleteMany({ via: "feed", "origin.feedUrl": { $in: dropped } });
  await meta.deleteMany({ type: "feed", feedUrl: { $in: dropped } });

  const stored = await episodes
    .find({ via: "feed" })
    .sort({ published: -1 })
    .toArray();
  const surplus = stored.slice(maxEpisodes).map((doc) => doc.id);
  await episodes.deleteMany({ id: { $in: surplus } });

  const kept = stored.slice(0, maxEpisodes);
  const inserted = kept.filter(({ id }) => !known.has(id)).length;
  await meta.replaceOne(
    { key: "lastEpisodesSync" },
    {
      key: "lastEpisodesSync",
      timestamp: new Date().toISOString(),
      episodeCount: kept.length,
      inserted,
    },
    { upsert: true },
  );

  return {
    success: true,
    total: kept.length,
    inserted,
    failed: failed.map(({ source, error }) => ({ title: source.title, error })),
    failedUrls: failed.map(({ source }) => source.xmlUrl),
  };
}
