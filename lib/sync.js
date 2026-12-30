import { syncFeeds } from "./feeds.js";
import { parseOpml } from "./opml.js";

/**
 * Fetch an address
 * @param {string} url - Address
 * @param {string} accept - Content types
 * @param {number} timeout - Fetch timeout in ms
 * @returns {Promise<Response>} Response
 */
async function request(url, accept, timeout) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeout),
    headers: { "User-Agent": "Indiekit-Podroll/1.0", Accept: accept },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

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
  const response = await request(
    `${url}${separator}nb=${fetchCount}`,
    "application/json",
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
 * @returns {Promise<object>} Sync result stats
 */
async function syncEpisodes(db, options) {
  const { episodesUrl, fetchTimeout, maxEpisodes, fetchCount } = options;

  try {
    const items = await fetchEpisodes(episodesUrl, fetchTimeout, fetchCount);
    const episodes = items.map(transformEpisode).slice(0, maxEpisodes);
    const collection = db.collection("podrollEpisodes");

    const before = await collection.countDocuments({});
    for (const episode of episodes) {
      await collection.replaceOne({ id: episode.id }, episode, { upsert: true });
    }
    const inserted = (await collection.countDocuments({})) - before;

    // FreshRSS now supplies the episodes: drop those read directly from feeds
    if (episodes.length > 0) await collection.deleteMany({ via: "feed" });

    await db.collection("podrollMeta").replaceOne(
      { key: "lastEpisodesSync" },
      {
        key: "lastEpisodesSync",
        timestamp: new Date().toISOString(),
        episodeCount: episodes.length,
        inserted,
      },
      { upsert: true },
    );

    return { success: true, total: episodes.length, inserted, failed: [] };
  } catch (error) {
    return { success: false, error: `FreshRSS: ${error.message}`, inserted: 0, failed: [] };
  }
}

/**
 * Take over the list of podcasts
 *
 * Podcasts are updated in place: a website that builds during a sync should not
 * find an empty list.
 * @param {object} db - Database
 * @param {object} options - Sync options
 * @returns {Promise<object>} Sync result stats
 */
async function syncSources(db, { opmlUrl, opmlUpload, fetchTimeout }) {
  if (!opmlUrl && !opmlUpload) return { success: true, skipped: true };

  try {
    const xml =
      opmlUpload ||
      (await (await request(opmlUrl, "application/xml, text/xml", fetchTimeout)).text());
    const podcasts = await parseOpml(xml);

    // An empty list is far more often a bad response than a wish to unsubscribe from
    // everything, and replacing the list with it drops every episode on the next feed sync.
    if (podcasts.length === 0) throw new Error("no podcasts in it");

    const collection = db.collection("podrollSources");
    const known = (await collection.find({}).toArray()).map(({ xmlUrl }) => xmlUrl);
    const listed = new Set(podcasts.map(({ xmlUrl }) => xmlUrl));
    const twice = known.filter((url, index) => known.indexOf(url) !== index);
    const gone = known.filter((url) => !listed.has(url));

    // Versions before 1.2.0 could list a podcast twice
    await collection.deleteMany({ xmlUrl: { $in: [...gone, ...twice] } });
    const timestamp = new Date().toISOString();
    for (const [order, podcast] of podcasts.entries()) {
      await collection.replaceOne(
        { xmlUrl: podcast.xmlUrl },
        { ...podcast, order, fetchedAt: timestamp },
        { upsert: true },
      );
    }

    await db.collection("podrollMeta").replaceOne(
      { key: "lastSourcesSync" },
      { key: "lastSourcesSync", timestamp, sourceCount: podcasts.length },
      { upsert: true },
    );

    return { success: true, total: podcasts.length };
  } catch (error) {
    return { success: false, error: `OPML: ${error.message}` };
  }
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
    opmlUpload: saved?.opmlUpload || options.opmlUpload,
  };
}

/**
 * Sync the list of podcasts, then their episodes
 * @param {object} db - Database
 * @param {object} configured - Options from the configuration file
 * @param {boolean} [isFull] - Read every feed, also those that did not change
 * @returns {Promise<object>} What happened
 */
async function sync(db, configured, isFull) {
  const options = await getOptions(db, configured);
  const sources = await syncSources(db, options);
  const episodes = options.episodesUrl
    ? await syncEpisodes(db, options)
    : await syncFeeds(db, options, isFull);

  const errors = [sources.error, episodes.error].filter(Boolean);
  const result = {
    sources,
    episodes,
    podcasts: await db.collection("podrollSources").countDocuments({}),
    inserted: episodes.inserted,
    failed: episodes.failed,
    ...(errors.length > 0 && { error: errors.join("; ") }),
    empty: !options.episodesUrl && !options.opmlUrl && !options.opmlUpload,
    timestamp: new Date().toISOString(),
  };

  const { podcasts, inserted, failed, timestamp } = result;
  await db.collection("podrollMeta").replaceOne(
    { key: "lastSync" },
    {
      key: "lastSync",
      timestamp,
      inserted,
      failed,
      ...(result.error && { error: result.error }),
    },
    { upsert: true },
  );

  if (result.error) console.error(`[Podroll] ${result.error}`);
  console.log(
    `[Podroll] ${podcasts} podcasts, ${inserted} new episodes, ${failed.length} podcasts failed`,
  );
  return result;
}

// Two syncs at the same time would undo each other’s work: the next one waits
let last = Promise.resolve();
let waiting = 0;

const inTurn = (work) => {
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

    const failed = new Set(result.episodes.failedUrls);
    const replaced = (await collection.find({ fetchedAt: { $lt: start } }).toArray())
      .filter(({ via, origin }) => !(via === "feed" && failed.has(origin?.feedUrl)))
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
