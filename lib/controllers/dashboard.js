import { getCollections, VISIBLE } from "../podcasts.js";
import { getWebUrl } from "../request.js";
import { getOptions, runSync, startAgain } from "../sync.js";
import { getMessage, setMessage } from "./flash.js";

/** Podcasts to name in a message; the list shows them all */
const NAMED = 5;

const getStored = (request) => getCollections(request.app.locals.application);
const getConfig = (request) => request.app.locals.application.podrollConfig;

/**
 * Say what a sync did
 * @param {object} request - Request
 * @param {object} result - Result of the sync
 */
function setSyncMessage(request, { empty, error, failed, inserted, podcasts }) {
  if (empty) return setMessage(request, "error", "syncEmpty");
  if (error) return setMessage(request, "error", "syncError", { error });
  if (failed.length > 0) {
    const names = failed.slice(0, NAMED).map(({ title, error }) => `${title} (${error})`);
    return setMessage(request, "error", "syncPartly", {
      count: inserted,
      failed: failed.length,
      names: names.join(", ") + (failed.length > NAMED ? ", …" : ""),
    });
  }
  setMessage(request, "success", "syncSuccess", { count: inserted, podcasts });
}

/**
 * Get what the page and the public status show
 * @param {Map} collections - Collections
 * @param {object} [filter] - Which podcasts and episodes to count
 * @returns {Promise<object>} Counts and dates
 */
async function getStats(collections, filter = {}) {
  const meta = collections.get("podrollMeta");
  const [episodeCount, sourceCount, episodes, sources] = await Promise.all([
    collections.get("podrollEpisodes").countDocuments(filter),
    collections.get("podrollSources").countDocuments(filter),
    meta.findOne({ key: "lastEpisodesSync" }),
    meta.findOne({ key: "lastSourcesSync" }),
  ]);
  return {
    episodeCount,
    sourceCount,
    lastEpisodesSync: episodes?.timestamp ?? null,
    lastSourcesSync: sources?.timestamp ?? null,
  };
}

/**
 * Wrap a button that syncs
 * @param {Function} work - Sync to run
 * @returns {Function} Controller
 */
const withSync = (work) => async (request, response) => {
  const collections = getStored(request);
  if (!collections) return response.status(503).json({ error: "Database not available" });
  try {
    setSyncMessage(request, await work(collections, getConfig(request)));
  } catch (error) {
    console.error("[Podroll] Sync failed:", error);
    setMessage(request, "error", "syncError", { error: error.message });
  }
  response.redirect(`${request.baseUrl}/`);
};

export const dashboardController = {
  /**
   * Where the podcasts come from
   * GET /sources
   */
  async get(request, response) {
    const collections = getStored(request);
    const configured = getConfig(request);
    const options = collections ? await getOptions(collections, configured) : configured;

    response.render("podroll-sources", {
      title: request.__("podroll.sources"),
      parent: { text: request.__("podroll.title"), href: `${request.baseUrl}/` },
      stats: collections ? await getStats(collections) : {},
      config: {
        episodesUrl: options.episodesUrl,
        opmlUrl: options.opmlUrl,
        syncInterval: options.syncInterval,
        maxEpisodes: Math.min(options.maxEpisodes, options.fetchCount),
      },
      mountPath: request.baseUrl,
      ...getMessage(request),
    });
  },

  /**
   * Save the addresses from FreshRSS, and sync
   * POST /settings
   */
  async saveSettings(request, response) {
    const collections = getStored(request);
    if (!collections) return response.status(503).json({ error: "Database not available" });

    const meta = collections.get("podrollMeta");
    const saved = await meta.findOne({ key: "settings" });
    await meta.replaceOne(
      { key: "settings" },
      {
        key: "settings",
        episodesUrl: getWebUrl(request.body?.episodesUrl) ?? "",
        opmlUrl: getWebUrl(request.body?.opmlUrl) ?? "",
        // Not yet taken over from an earlier version
        opmlUpload: saved?.opmlUpload ?? "",
        updatedAt: new Date().toISOString(),
      },
      { upsert: true },
    );

    // Reading every podcast can take a while: the list shows how it went
    runSync(collections, getConfig(request)).catch((error) =>
      console.error("[Podroll] Sync failed:", error.message),
    );
    setMessage(request, "success", "settingsSaved");
    response.redirect(`${request.baseUrl}/`);
  },

  /**
   * Sync now
   * POST /sync
   */
  sync: withSync(runSync),

  /**
   * Replace the stored episodes with what can be fetched now
   * POST /clear-resync
   */
  clearResync: withSync(startAgain),

  /**
   * Status, for everyone
   * GET /api/status
   */
  async status(request, response) {
    const collections = getStored(request);
    if (!collections) {
      return response.json({ status: "unavailable", message: "Database not connected" });
    }
    const stats = await getStats(collections, VISIBLE);
    response.json({
      status: "ok",
      episodes: { count: stats.episodeCount, lastSync: stats.lastEpisodesSync },
      sources: { count: stats.sourceCount, lastSync: stats.lastSourcesSync },
    });
  },
};
