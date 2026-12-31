import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { parseString } from "xml2js";

import { setChecked } from "./podcasts.js";
import { request } from "./request.js";

const parseXml = promisify(parseString);

const EPISODES_PER_FEED = 10;
const CONCURRENCY = 4;

const asArray = (value) => (value === undefined ? [] : [value].flat());

/** xml2js gives a string, or an object with `_` when the element has attributes */
const text = (value) => {
  const [first] = asArray(value);
  return String((typeof first === "object" ? first._ : first) ?? "").trim();
};

const readChannel = async (xml) => {
  const result = await parseXml(xml, { explicitArray: false });
  const channel = result?.rss?.channel;
  if (!channel) throw new Error("not an RSS feed");
  return channel;
};

/**
 * Read what a feed says about the podcast itself
 * @param {string} xml - Feed
 * @returns {Promise<{title: string, htmlUrl: string, hasAudio: boolean}>} Podcast
 */
export async function readFeed(xml) {
  const channel = await readChannel(xml);
  return {
    title: text(channel.title),
    htmlUrl: text(asArray(channel.link).filter((link) => text(link))),
    hasAudio: asArray(channel.item).some((item) => item.enclosure),
  };
}

/**
 * Read the newest episodes from a podcast's RSS feed
 * ponytail: RSS 2.0 only, the format podcasts use; add Atom if one turns up
 * @param {string} xml - Feed
 * @param {object} source - Podcast, from podrollSources
 * @returns {Promise<Array>} Episodes, newest first
 */
export async function parseFeed(xml, source) {
  const channel = await readChannel(xml);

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
  const response = await request(source.xmlUrl, timeout, {
    Accept: "application/rss+xml, application/xml, text/xml, */*;q=0.1",
    ...(cached?.etag && { "If-None-Match": cached.etag }),
    ...(cached?.lastModified && { "If-Modified-Since": cached.lastModified }),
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
        { ...episode, fetchedAt, ...(source.hidden && { hidden: true }) },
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
 * Read the feed of a podcast, and remember how that went
 * @param {object} db - Database
 * @param {object} podcast - Podcast
 * @param {number} timeout - Fetch timeout in ms
 * @param {boolean} [isFull] - Read the feed also if it did not change
 * @returns {Promise<string|null>} What went wrong, if anything
 */
export async function checkFeed(db, podcast, timeout, isFull) {
  let problem = null;
  try {
    await syncFeed(db, podcast, timeout, isFull);
  } catch (error) {
    problem = error.message.split("\n")[0];
    console.error(`[Podroll] ${podcast.xmlUrl}: ${problem}`);
  }
  await setChecked(db, podcast, problem);
  return problem;
}

/**
 * Read episodes from the feeds of podcasts
 * @param {object} db - Database
 * @param {object} options - Sync options
 * @param {object[]} podcasts - Podcasts to read
 * @param {boolean} [isFull] - Read every feed, also those that did not change
 * @returns {Promise<object>} New episodes, and podcasts that failed
 */
export async function syncFeeds(db, { fetchTimeout, maxEpisodes }, podcasts, isFull) {
  const episodes = db.collection("podrollEpisodes");
  const getStored = () =>
    episodes.find({ via: "feed" }).sort({ published: -1 }).toArray();

  const known = new Set((await getStored()).map(({ id }) => id));
  const failed = [];
  const queue = [...podcasts];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let podcast = queue.shift(); podcast; podcast = queue.shift()) {
        const error = await checkFeed(db, podcast, fetchTimeout, isFull);
        if (error) failed.push({ podcast, error });
      }
    }),
  );

  // The oldest episodes over the limit
  const stored = await getStored();
  const surplus = stored.slice(maxEpisodes).map(({ id }) => id);
  await episodes.deleteMany({ id: { $in: surplus } });

  return {
    inserted: stored.slice(0, maxEpisodes).filter(({ id }) => !known.has(id)).length,
    failed: failed.map(({ podcast, error }) => ({ title: podcast.title, error })),
    failedUrls: failed.map(({ podcast }) => podcast.xmlUrl),
  };
}

/**
 * Forget the feeds of podcasts that are not read any more
 * @param {object} db - Database
 * @param {object[]} podcasts - Podcasts that are
 */
export async function forgetFeeds(db, podcasts) {
  const meta = db.collection("podrollMeta");
  const read = new Set(podcasts.map(({ xmlUrl }) => xmlUrl));
  const dropped = (await meta.find({ type: "feed" }).toArray())
    .map(({ feedUrl }) => feedUrl)
    .filter((feedUrl) => !read.has(feedUrl));
  await db
    .collection("podrollEpisodes")
    .deleteMany({ via: "feed", "origin.feedUrl": { $in: dropped } });
  await meta.deleteMany({ type: "feed", feedUrl: { $in: dropped } });
}
