import { forgetFeeds, syncFeeds } from "./feeds.js";
import { parseOpml } from "./opml.js";
import {
  addPodcasts,
  followList,
  getIsHidden,
  getPodcasts,
  setChecked,
  unfollowList,
} from "./podcasts.js";
import { request } from "./request.js";

const get = async (url, accept, timeout) => {
  const response = await request(url, timeout, { Accept: accept });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
};

/**
 * Fetch episodes from FreshRSS greader API
 * @param {string} url - FreshRSS API URL
 * @param {number} timeout - Fetch timeout in ms
 * @param {number} fetchCount - Number of items to request from FreshRSS
 * @returns {Promise<Array>} Array of episode objects
 */
async function fetchEpisodes(url, timeout, fetchCount) {
  // FreshRSS gives 20 items unless asked for more, which misses most episodes
  const separator = url.includes("?") ? "&" : "?";
  const response = await get(
    `${url}${separator}nb=${fetchCount}`,
    "application/json, */*;q=0.1",
    timeout,
  );
  const { items } = await response.json();
  return items || [];
}

/**
 * Decode HTML entities in URLs (FreshRSS returns XML-encoded URLs)
 * @param {string} str
 * @returns {string}
 */
function decodeHtmlEntities(str) {
  if (!str) return str;
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Transform FreshRSS episode to our schema
 * @param {object} item - FreshRSS item
 * @returns {object} Transformed episode
 */
function transformEpisode(item) {
  // Extract enclosure (audio file)
  let enclosure = null;
  if (item.enclosure && item.enclosure.length > 0) {
    const enc = item.enclosure[0];
    enclosure = {
      url: decodeHtmlEntities(enc.href || enc.url),
      type: enc.type || "audio/mpeg",
      length: enc.length ? parseInt(enc.length, 10) : 0,
    };
  }

  // Extract origin (podcast source)
  let origin = null;
  if (item.origin) {
    origin = {
      streamId: item.origin.streamId || "",
      title: item.origin.title || "",
      htmlUrl: item.origin.htmlUrl || "",
      feedUrl: item.origin.feedUrl || "",
    };
  }

  // Get canonical URL
  let url = "";
  if (item.canonical && item.canonical.length > 0) {
    url = item.canonical[0].href || "";
  } else if (item.alternate && item.alternate.length > 0) {
    url = item.alternate[0].href || "";
  }

  return {
    id: item["frss:id"] || item.id || item.guid,
    guid: item.guid || item.id,
    title: item.title || "Untitled Episode",
    url: url,
    published: item.published ? new Date(item.published * 1000).toISOString() : new Date().toISOString(),
    content: item.content?.content || item.summary?.content || "",
    author: item.author || "",
    enclosure: enclosure,
    origin: origin,
    categories: item.categories || [],
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Take over the latest episodes from FreshRSS
 * @param {object} db - Database
 * @param {object} options - Sync options
 * @param {object[]} podcasts - Podcasts
 * @returns {Promise<{total: number, inserted: number, error?: string}>} Result
 */
async function syncEpisodes(db, options, podcasts) {
  const { episodesUrl, fetchTimeout, maxEpisodes, fetchCount } = options;

  try {
    const items = await fetchEpisodes(episodesUrl, fetchTimeout, fetchCount);
    const isHidden = getIsHidden(podcasts);
    // Read from their own feed
    const own = new Set(
      podcasts.filter(({ from }) => from === "own").map(({ xmlUrl }) => xmlUrl),
    );
    const episodes = items
      .map(transformEpisode)
      .filter(({ origin }) => !own.has(origin?.feedUrl))
      .slice(0, maxEpisodes);
    const collection = db.collection("podrollEpisodes");

    const before = await collection.countDocuments({});
    for (const episode of episodes) {
      await collection.replaceOne(
        { id: episode.id },
        { ...episode, ...(isHidden(episode) && { hidden: true }) },
        { upsert: true },
      );
    }
    const inserted = (await collection.countDocuments({})) - before;
    return { total: episodes.length, inserted };
  } catch (error) {
    return { total: 0, inserted: 0, error: `FreshRSS: ${error.message}` };
  }
}

/**
 * Follow the podcasts at the address of the subscriptions, if there is one
 * @param {object} db - Database
 * @param {object} options - Sync options
 * @returns {Promise<string|undefined>} What went wrong, if anything
 */
async function syncList(db, { opmlUrl, opmlUpload, fetchTimeout }) {
  if (!opmlUrl && !opmlUpload) {
    await unfollowList(db);
    return;
  }

  try {
    const xml =
      opmlUpload ||
      (await (await get(opmlUrl, "application/xml, text/xml, */*;q=0.1", fetchTimeout)).text());
    const listed = await parseOpml(xml);

    // An empty list is far more often a bad response than a wish to unsubscribe from
    // everything, and following it drops every episode on the next feed sync.
    if (listed.length === 0) throw new Error("no podcasts in it");

    await followList(db, listed);
    await db.collection("podrollMeta").replaceOne(
      { key: "lastSourcesSync" },
      { key: "lastSourcesSync", timestamp: new Date().toISOString(), sourceCount: listed.length },
      { upsert: true },
    );
  } catch (error) {
    return `OPML: ${error.message}`;
  }
}

/**
 * Versions before 1.3.0 kept an uploaded file, and read it at every sync. Its
 * podcasts become the own list, once.
 * @param {object} db - Database
 */
async function importUpload(db) {
  const meta = db.collection("podrollMeta");
  const saved = await meta.findOne({ key: "settings" });
  if (!saved?.opmlUpload) return;

  await addPodcasts(db, await parseOpml(saved.opmlUpload).catch(() => []));
  await meta.updateOne({ key: "settings" }, { $set: { opmlUpload: "" } });
}

/**
 * Get options, with the settings saved in Indiekit over those of the
 * configuration file
 * @param {object} db - Database
 * @param {object} options - Options from the configuration file
 * @returns {Promise<object>} Options in effect
 */
export async function getOptions(db, options) {
  const saved = await db.collection("podrollMeta").findOne({ key: "settings" });
  return {
    ...options,
    episodesUrl: saved?.episodesUrl || options.episodesUrl,
    opmlUrl: saved?.opmlUrl || options.opmlUrl,
  };
}

/**
 * Sync the list of podcasts, then their episodes: from FreshRSS for those that
 * are in it, and from their feed for all others
 * @param {object} db - Database
 * @param {object} configured - Options from the configuration file
 * @param {boolean} [isFull] - Read every feed, also those that did not change
 * @returns {Promise<object>} What happened
 */
async function sync(db, configured, isFull) {
  const options = await getOptions(db, configured);
  await importUpload(db);
  const listError = await syncList(db, options);
  const podcasts = await getPodcasts(db);

  const hasFreshRss = Boolean(options.episodesUrl);
  const freshRss = hasFreshRss
    ? await syncEpisodes(db, options, podcasts)
    : { total: 0, inserted: 0 };
  const read = podcasts.filter(({ from }) => from === "own" || !hasFreshRss);
  const feeds = await syncFeeds(db, options, read, isFull);
  for (const podcast of podcasts) {
    if (podcast.lastError && !read.includes(podcast)) await setChecked(db, podcast, null);
  }
  // Until FreshRSS supplies the episodes, keep those read from feeds
  await forgetFeeds(db, hasFreshRss && freshRss.total === 0 ? podcasts : read);

  const error = [listError, freshRss.error].filter(Boolean).join("; ");
  const timestamp = new Date().toISOString();
  const inserted = freshRss.inserted + feeds.inserted;
  const { failed } = feeds;
  const meta = db.collection("podrollMeta");
  await meta.replaceOne(
    { key: "lastEpisodesSync" },
    { key: "lastEpisodesSync", timestamp, inserted },
    { upsert: true },
  );
  await meta.replaceOne(
    { key: "lastSync" },
    { key: "lastSync", timestamp, inserted, failed, ...(error && { error }) },
    { upsert: true },
  );

  if (error) console.error(`[Podroll] ${error}`);
  console.log(
    `[Podroll] ${podcasts.length} podcasts, ${inserted} new episodes, ${failed.length} podcasts failed`,
  );
  return {
    podcasts: podcasts.length,
    inserted,
    failed,
    failedUrls: feeds.failedUrls,
    // Whether what FreshRSS supplied before can be replaced
    hasFreshEpisodes: !hasFreshRss || freshRss.total > 0,
    ...(error && { error }),
    empty: podcasts.length === 0 && !hasFreshRss && !options.opmlUrl && !options.opmlUpload,
    timestamp,
  };
}

// Two syncs at the same time would undo each other’s work: the next one waits
let last = Promise.resolve();
let waiting = 0;

/**
 * Do something when no sync is running
 * @param {Function} work - What to do
 * @returns {Promise<any>} Its result
 */
export const inTurn = (work) => {
  waiting++;
  const turn = last.then(work).finally(() => waiting--);
  last = turn.catch(() => {});
  return turn;
};

/**
 * Run a full sync, after any that is running
 * @param {object} db - Database
 * @param {object} options - Options from the configuration file
 * @returns {Promise<object>} What happened
 */
export const runSync = (db, options) => inTurn(() => sync(db, options));

/**
 * Replace every stored episode with what can be fetched now. Nothing is deleted
 * before the new episodes are there: FreshRSS and feeds only have recent ones.
 * @param {object} db - Database
 * @param {object} options - Options from the configuration file
 * @returns {Promise<object>} What happened
 */
export const startAgain = (db, options) =>
  inTurn(async () => {
    const start = new Date().toISOString();
    const result = await sync(db, options, true);
    const collection = db.collection("podrollEpisodes");
    const hasNew = (await collection.find({}).toArray()).some(
      ({ fetchedAt }) => fetchedAt >= start,
    );
    if (result.error || !hasNew) return result;

    const failed = new Set(result.failedUrls);
    const replaced = (await collection.find({ fetchedAt: { $lt: start } }).toArray())
      .filter(({ via, origin }) =>
        via === "feed" ? !failed.has(origin?.feedUrl) : result.hasFreshEpisodes,
      )
      .map(({ id }) => id);
    await collection.deleteMany({ id: { $in: replaced } });
    return result;
  });

/**
 * Start background sync interval
 *
 * Indiekit opens its database after plug-ins are initialised, so the database
 * is looked up when a sync runs, not when it is scheduled.
 * @param {object} Indiekit - Indiekit instance
 * @param {object} options - Sync options
 * @returns {Function} Stop syncing
 */
export function startSync(Indiekit, options) {
  const { syncInterval } = options;

  const syncNow = async () => {
    const db = Indiekit.database;
    if (!db || waiting > 0) return;
    try {
      await runSync(db, options);
    } catch (error) {
      console.error("[Podroll] Sync failed:", error.message);
    }
  };

  // Initial sync after short delay, then periodically
  const initial = setTimeout(syncNow, 5000);
  const periodic = setInterval(syncNow, syncInterval);

  console.log(`[Podroll] Background sync started (interval: ${syncInterval / 1000}s)`);

  return () => {
    clearTimeout(initial);
    clearInterval(periodic);
  };
}
