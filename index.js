import express from "express";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { dashboardController } from "./lib/controllers/dashboard.js";
import { episodesController } from "./lib/controllers/episodes.js";
import { openFormatsController } from "./lib/controllers/open-formats.js";
import { podcastsController } from "./lib/controllers/podcasts.js";
import { sourcesController } from "./lib/controllers/sources.js";
import { startSync } from "./lib/sync.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const protectedRouter = express.Router();
const publicRouter = express.Router();

const defaults = {
  mountPath: "/podrollapi",
  syncInterval: 900_000, // 15 minutes
  fetchCount: 200, // Items to request from FreshRSS (nb parameter)
  maxEpisodes: 200,
  fetchTimeout: 15_000,
  // These should be overridden in config
  episodesUrl: "",
  opmlUrl: "",
  opmlUpload: "",
};

export default class PodrollEndpoint {
  name = "Podcast roll endpoint";

  constructor(options = {}) {
    this.options = { ...defaults, ...options };
    this.mountPath = this.options.mountPath;
  }

  get localesDirectory() {
    return path.join(__dirname, "locales");
  }

  get navigationItems() {
    return {
      href: this.options.mountPath,
      text: "podroll.title",
      requiresDatabase: true,
    };
  }

  get shortcutItems() {
    return {
      url: this.options.mountPath,
      name: "podroll.title",
      iconName: "syndicate",
      requiresDatabase: true,
    };
  }

  /**
   * Protected routes (require authentication)
   * Admin dashboard and management
   */
  get routes() {
    // Podcasts
    protectedRouter.get("/", podcastsController.list);
    protectedRouter.get("/podcasts/new", podcastsController.newForm);
    protectedRouter.post("/podcasts", podcastsController.create);
    protectedRouter.post("/import", podcastsController.importFile);
    protectedRouter.get("/podcasts/:id", podcastsController.edit);
    protectedRouter.post("/podcasts/:id", podcastsController.update);
    protectedRouter.post("/podcasts/:id/remove", podcastsController.remove);
    protectedRouter.post("/podcasts/:id/hide", podcastsController.hide);
    protectedRouter.post("/podcasts/:id/show", podcastsController.show);
    protectedRouter.post("/podcasts/:id/refresh", podcastsController.refresh);

    // Where they come from, and syncing
    protectedRouter.get("/sources", dashboardController.get);
    protectedRouter.post("/settings", dashboardController.saveSettings);
    protectedRouter.post("/sync", dashboardController.sync);
    protectedRouter.post("/clear-resync", dashboardController.clearResync);

    return protectedRouter;
  }

  /**
   * Public routes (no authentication required)
   * Read-only data for any website or theme
   */
  get routesPublic() {
    // Open formats: episodes as JSON Feed, podcasts as OPML
    publicRouter.get("/feed.json", openFormatsController.episodes);
    publicRouter.get("/subscriptions.opml", openFormatsController.podcasts);

    // Episodes API (read-only)
    publicRouter.get("/api/episodes", episodesController.list);
    publicRouter.get("/api/episodes/:id", episodesController.get);

    // Sources/OPML API (read-only)
    publicRouter.get("/api/sources", sourcesController.list);

    // Status API
    publicRouter.get("/api/status", dashboardController.status);

    return publicRouter;
  }

  init(Indiekit) {
    Indiekit.addEndpoint(this);

    // Indiekit sets this at each request, but background work can start before
    // the first one
    Indiekit.config.application.collections = Indiekit.collections;
    Indiekit.addCollection("podrollEpisodes", [
      { key: { id: 1 } },
      { key: { "origin.feedUrl": 1 } },
    ]);
    Indiekit.addCollection("podrollSources", [{ key: { xmlUrl: 1 } }]);
    Indiekit.addCollection("podrollMeta", [{ key: { key: 1 } }]);

    // Store config in application for controller access
    Indiekit.config.application.podrollConfig = this.options;
    Indiekit.config.application.podrollEndpoint = this.mountPath;

    // Episodes and podcasts may be configured later, from the admin dashboard;
    // each sync reads the settings saved there.
    this._stopSync = startSync(Indiekit, this.options);
  }

  destroy() {
    this._stopSync?.();
  }
}
