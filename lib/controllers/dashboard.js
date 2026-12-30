import { parseOpml } from "../opml.js";
import { getOptions, runSync, startAgain } from "../sync.js";

/** Podcasts to name in a message; the page lists them all */
const NAMED = 5;

/**
 * Say what a sync did
 * @param {object} request - Request
 * @param {object} result - Result of the sync
 * @returns {object} Message for the page
 */
function getMessage(request, { empty, error, failed, inserted, podcasts }) {
  if (empty) return { type: "error", content: request.__("podroll.syncEmpty") };
  if (error) {
    return { type: "error", content: request.__("podroll.syncError", { error }) };
  }
  if (failed.length > 0) {
    const names = failed
      .slice(0, NAMED)
      .map(({ title, error }) => `${title} (${error})`);
    return {
      type: "error",
      content: request.__("podroll.syncPartly", {
        count: inserted,
        failed: failed.length,
        names: names.join(", ") + (failed.length > NAMED ? ", …" : ""),
      }),
    };
  }
  return {
    type: "success",
    content: request.__("podroll.syncSuccess", { count: inserted, podcasts }),
  };
}

/**
 * Extract and clear flash messages from session
 * Returns { success, error } for Indiekit's native notificationBanner
 */
function consumeFlashMessage(request) {
  const result = {};
  if (request.session?.messages?.length) {
    const msg = request.session.messages[0];
    if (msg.type === "success") result.success = msg.content;
    else if (msg.type === "error" || msg.type === "warning")
      result.error = msg.content;
    request.session.messages = null;
  }
  return result;
}

/**
 * Dashboard controller for admin UI
 */
export const dashboardController = {
  /**
   * Render dashboard
   * GET /
   */
  async get(request, response) {
    try {
      const { application } = request.app.locals;
      const db = application.getPodrollDb();

      let stats = {
        episodeCount: 0,
        sourceCount: 0,
        lastEpisodesSync: null,
        lastSourcesSync: null,
      };
      let lastSync;

      if (db) {
        let episodesMeta, sourcesMeta, episodeCount, sourceCount;
        [episodeCount, sourceCount, episodesMeta, sourcesMeta, lastSync] =
          await Promise.all([
            db.collection("podrollEpisodes").countDocuments(),
            db.collection("podrollSources").countDocuments(),
            db
              .collection("podrollMeta")
              .findOne({ key: "lastEpisodesSync" }),
            db
              .collection("podrollMeta")
              .findOne({ key: "lastSourcesSync" }),
            db.collection("podrollMeta").findOne({ key: "lastSync" }),
          ]);

        // Convert Date objects to ISO strings for Nunjucks date filter
        const toISO = (d) => (d instanceof Date ? d.toISOString() : d);

        stats = {
          episodeCount,
          sourceCount,
          lastEpisodesSync: toISO(episodesMeta?.timestamp) || null,
          lastSourcesSync: toISO(sourcesMeta?.timestamp) || null,
        };
      }

      const options = db
        ? await getOptions(db, application.podrollConfig)
        : application.podrollConfig;

      // Extract flash messages for native Indiekit notification banner
      const flash = consumeFlashMessage(request);

      response.render("dashboard", {
        title: response.__("podroll.title"),
        stats,
        lastSync,
        config: {
          episodesUrl: options.episodesUrl,
          opmlUrl: options.opmlUrl,
          hasOpmlUpload: Boolean(options.opmlUpload),
          syncInterval: options.syncInterval,
          maxEpisodes: Math.min(options.maxEpisodes, options.fetchCount),
        },
        mountPath: request.baseUrl,
        ...flash,
      });
    } catch (error) {
      console.error("[Podroll] Dashboard error:", error);
      response.status(500).render("error", {
        title: "Error",
        message: error.message,
      });
    }
  },

  /**
   * Save settings
   * POST /settings
   */
  async saveSettings(request, response) {
    try {
      const { application } = request.app.locals;
      const db = application.getPodrollDb();

      if (!db) {
        return response.status(503).json({ error: "Database not available" });
      }

      const { episodesUrl, opmlUrl, clearOpmlFile } = request.body;

      const existingSettings = await db
        .collection("podrollMeta")
        .findOne({ key: "settings" });

      let opmlUpload = existingSettings?.opmlUpload || "";

      if (clearOpmlFile === "1") {
        opmlUpload = "";
      }

      const uploadedFileRaw = request.files?.opmlFile;
      const uploadedFile = Array.isArray(uploadedFileRaw)
        ? uploadedFileRaw[0]
        : uploadedFileRaw;

      if (uploadedFile) {
        const uploadedName = String(uploadedFile.name || "");
        const uploadedType = String(uploadedFile.mimetype || "").toLowerCase();
        const isXmlName = /\.(opml|xml)$/i.test(uploadedName);
        const isXmlType = uploadedType.includes("xml");

        if (!isXmlName && !isXmlType) {
          throw new Error(request.__("podroll.opmlFileInvalidType"));
        }

        if (uploadedFile.size > 1_048_576) {
          throw new Error(request.__("podroll.opmlFileTooLarge"));
        }

        const opmlText = Buffer.from(uploadedFile.data).toString("utf8").trim();
        const podcasts = await parseOpml(opmlText).catch(() => []);
        if (podcasts.length === 0) {
          throw new Error(request.__("podroll.opmlFileInvalidContent"));
        }

        opmlUpload = opmlText;
      }

      await db.collection("podrollMeta").replaceOne(
        { key: "settings" },
        {
          key: "settings",
          episodesUrl: episodesUrl || "",
          opmlUrl: opmlUrl || "",
          opmlUpload,
          updatedAt: new Date().toISOString(),
        },
        { upsert: true },
      );

      // Reading every podcast can take a while: the page shows how it went
      runSync(db, application.podrollConfig).catch((error) =>
        console.error("[Podroll] Sync failed:", error.message),
      );

      request.session.messages = [
        { type: "success", content: request.__("podroll.settingsSaved") },
      ];
      response.redirect(request.baseUrl);
    } catch (error) {
      console.error("[Podroll] Settings save error:", error);
      request.session.messages = [
        { type: "error", content: error.message },
      ];
      response.redirect(request.baseUrl);
    }
  },

  /**
   * Manual sync trigger
   * POST /sync
   */
  async sync(request, response) {
    try {
      const { application } = request.app.locals;
      const db = application.getPodrollDb();

      if (!db) {
        return response.status(503).json({ error: "Database not available" });
      }

      const result = await runSync(db, application.podrollConfig);
      request.session.messages = [getMessage(request, result)];
      response.redirect(request.baseUrl);
    } catch (error) {
      console.error("[Podroll] Sync error:", error);
      request.session.messages = [
        { type: "error", content: error.message },
      ];
      response.redirect(request.baseUrl);
    }
  },

  /**
   * Replace the stored episodes with what can be fetched now
   * POST /clear-resync
   */
  async clearResync(request, response) {
    try {
      const { application } = request.app.locals;
      const db = application.getPodrollDb();

      if (!db) {
        return response.status(503).json({ error: "Database not available" });
      }

      const result = await startAgain(db, application.podrollConfig);
      request.session.messages = [getMessage(request, result)];
      response.redirect(request.baseUrl);
    } catch (error) {
      console.error("[Podroll] Clear/resync error:", error);
      request.session.messages = [
        { type: "error", content: error.message },
      ];
      response.redirect(request.baseUrl);
    }
  },

  /**
   * Status API (public)
   * GET /api/status
   */
  async status(request, response) {
    try {
      const { application } = request.app.locals;
      const db = application.getPodrollDb();

      if (!db) {
        return response.json({
          status: "unavailable",
          message: "Database not connected",
        });
      }

      const [episodeCount, sourceCount, episodesMeta, sourcesMeta] =
        await Promise.all([
          db.collection("podrollEpisodes").countDocuments(),
          db.collection("podrollSources").countDocuments(),
          db
            .collection("podrollMeta")
            .findOne({ key: "lastEpisodesSync" }),
          db
            .collection("podrollMeta")
            .findOne({ key: "lastSourcesSync" }),
        ]);

      response.json({
        status: "ok",
        episodes: {
          count: episodeCount,
          lastSync: episodesMeta?.timestamp || null,
        },
        sources: {
          count: sourceCount,
          lastSync: sourcesMeta?.timestamp || null,
        },
      });
    } catch (error) {
      response.status(500).json({
        status: "error",
        message: error.message,
      });
    }
  },
};
