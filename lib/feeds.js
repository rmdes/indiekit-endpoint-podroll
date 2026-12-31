import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { parseString } from "xml2js";

import { getPodcasts, setChecked, setImage } from "./podcasts.js";
import { getWebUrl, request } from "./request.js";

const parseXml = promisify(parseString);

const EPISODES_PER_FEED = 10;
const CONCURRENCY = 4;

const asArray = (value) => (value === undefined ? [] : [value].flat());

/** xml2js gives a string, or an object with `_` when the element has attributes */
const text = (value) => {
  const [first] = asArray(value);
  return String((typeof first === "object" ? first._ : first) ?? "").trim();
};

const getImage = (parent) =>
  getWebUrl(asArray(parent["itunes:image"])[0]?.$?.href) ??
  getWebUrl(text(asArray(parent.image)[0]?.url));

/**
 * Get a length in seconds. Feeds write 3723, 62:03 or 1:02:03.
 * @param {string} value - Length
 * @returns {number|undefined} Seconds, if it is one
 */
const getSeconds = (value) => {
  if (!/^\d+(:\d+){0,2}(\.\d+)?$/.test(value)) return;
  const seconds = value.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  return Math.round(seconds) || undefined;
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
 * @returns {Promise<{title: string, htmlUrl: string, image?: string, hasAudio: boolean}>} Podcast
 */
export async function readFeed(xml) {
  const channel = await readChannel(xml);
  return {
    title: text(channel.title),
    htmlUrl: text(asArray(channel.link).filter((link) => text(link))),
    image: getImage(channel),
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
      const image = getImage(item);
      const duration = getSeconds(text(item["itunes:duration"]));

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
          ...(image && { image }),
          ...(duration && { duration }),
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
 * @param {Map} collections - Collections
 * @param {object} source - Podcast, from podrollSources
 * @param {number} timeout - Fetch timeout in ms
 * @param {boolean} [isFull] - Read the feed also if it did not change
 */
async function syncFeed(collections, source, timeout, isFull) {
  const meta = collections.get("podrollMeta");
  const key = `feed:${source.xmlUrl}`;
  // Podcasts from before 1.4.0 have no `image` yet, not even an empty one
  const cached =
    isFull || source.image === undefined ? undefined : await meta.findOne({ key });

  // Feeds run to several megabytes: ask only for what changed
  const response = await request(source.xmlUrl, timeout, {
    Accept: "application/rss+xml, application/xml, text/xml, */*;q=0.1",
    ...(cached?.etag && { "If-None-Match": cached.etag }),
    ...(cached?.lastModified && { "If-Modified-Since": cached.lastModified }),
  });
  if (response.status === 304) return;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const xml = await response.text();
  const episodes = await parseFeed(xml, source);
  await setImage(collections, source, (await readFeed(xml)).image);
  const fetchedAt = new Date().toISOString();
  for (const episode of episodes) {
    await collections
      .get("podrollEpisodes")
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
 * @param {Map} collections - Collections
 * @param {object} podcast - Podcast
 * @param {number} timeout - Fetch timeout in ms
 * @param {boolean} [isFull] - Read the feed also if it did not change
 * @returns {Promise<string|null>} What went wrong, if anything
 */
export async function checkFeed(collections, podcast, timeout, isFull) {
  let problem = null;
  try {
    await syncFeed(collections, podcast, timeout, isFull);
  } catch (error) {
    problem = error.message.split("\n")[0];
    console.error(`[Podroll] ${podcast.xmlUrl}: ${problem}`);
  }
  await setChecked(collections, podcast, problem);
  return problem;
}

/**
 * Read episodes from the feeds of podcasts
 * @param {Map} collections - Collections
 * @param {object} options - Sync options
 * @param {object[]} podcasts - Podcasts to read
 * @param {boolean} [isFull] - Read every feed, also those that did not change
 * @returns {Promise<object>} New episodes, and podcasts that failed
 */
export async function syncFeeds(collections, { fetchTimeout, maxEpisodes }, podcasts, isFull) {
  const episodes = collections.get("podrollEpisodes");
  const getStored = () =>
    episodes.find({ via: "feed" }).sort({ published: -1 }).toArray();

  const known = new Set((await getStored()).map(({ id }) => id));
  const failed = [];
  const queue = [...podcasts];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let podcast = queue.shift(); podcast; podcast = queue.shift()) {
        const error = await checkFeed(collections, podcast, fetchTimeout, isFull);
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
 * @param {Map} collections - Collections
 * @param {object[]} podcasts - Podcasts that are
 */
export async function forgetFeeds(collections, podcasts) {
  const meta = collections.get("podrollMeta");
  const read = new Set(podcasts.map(({ xmlUrl }) => xmlUrl));
  const dropped = (await meta.find({ type: "feed" }).toArray())
    .map(({ feedUrl }) => feedUrl)
    .filter((feedUrl) => !read.has(feedUrl));
  await collections
    .get("podrollEpisodes")
    .deleteMany({ via: "feed", "origin.feedUrl": { $in: dropped } });
  await meta.deleteMany({ type: "feed", feedUrl: { $in: dropped } });
}

/** Artwork hardly ever changes, and a feed can be several megabytes */
const ARTWORK_AGE = 30 * 24 * 60 * 60 * 1000;
const ARTWORK_PER_SYNC = 5;

/**
 * Read the artwork of podcasts whose episodes come from FreshRSS, which does not
 * pass it on: a few at each sync
 * @param {Map} collections - Collections
 * @param {object[]} podcasts - Podcasts from FreshRSS
 * @param {number} timeout - Fetch timeout in ms
 */
export async function syncArtwork(collections, podcasts, timeout) {
  const before = new Date(Date.now() - ARTWORK_AGE).toISOString();
  const due = podcasts
    .filter(({ imageCheckedAt }) => !imageCheckedAt || imageCheckedAt < before)
    .slice(0, ARTWORK_PER_SYNC);

  await Promise.all(
    due.map(async (podcast) => {
      // Without an answer, keep what there is
      let { image } = podcast;
      try {
        const response = await request(podcast.xmlUrl, timeout);
        if (response.ok) ({ image } = await readFeed(await response.text()));
      } catch {
        // FreshRSS supplies the episodes: only the artwork is missing
      }
      await setImage(collections, podcast, image);
    }),
  );
}

/**
 * Get a function that gives the picture of an episode, or of its podcast
 * @param {Map} collections - Collections
 * @returns {Promise<(episode: object) => string|undefined>} Function
 */
export async function getArtwork(collections) {
  const images = new Map();
  for (const { xmlUrl, title, image } of await getPodcasts(collections)) {
    if (!image) continue;
    images.set(xmlUrl, image);
    images.set(title, image);
  }
  return ({ image, origin }) =>
    image ?? images.get(origin?.feedUrl) ?? images.get(origin?.title);
}
