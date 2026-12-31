import { getArtwork } from "../feeds.js";
import { jsonFeed, opml } from "../open-formats.js";
import { getCollections, VISIBLE } from "../podcasts.js";

const title = "Podroll";

/**
 * The same data as the JSON API, in formats other software already reads
 */
export const openFormatsController = {
  /**
   * Episodes, newest first, as JSON Feed
   * GET /feed.json
   * Query params: limit (default 50, at most 200)
   */
  async episodes(request, response) {
    const { application } = request.app.locals;
    const collections = getCollections(application);
    if (!collections) return response.status(503).json({ error: "Database not available" });

    const limit = Math.min(Math.max(Number.parseInt(request.query.limit, 10) || 50, 1), 200);
    const episodes = await collections
      .get("podrollEpisodes")
      .find(VISIBLE)
      .sort({ published: -1 })
      .limit(limit)
      .toArray();

    response.type("application/feed+json").send(
      JSON.stringify(
        jsonFeed(episodes, {
          title,
          feedUrl: new URL(`${request.baseUrl}/feed.json`, application.url).href,
          homePageUrl: application.url,
          getImage: await getArtwork(collections),
        }),
      ),
    );
  },

  /**
   * Podcasts, as an OPML subscription list
   * GET /subscriptions.opml
   */
  async podcasts(request, response) {
    const collections = getCollections(request.app.locals.application);
    if (!collections) return response.status(503).json({ error: "Database not available" });

    const sources = await collections
      .get("podrollSources")
      .find(VISIBLE)
      .sort({ category: 1, order: 1 })
      .toArray();

    response.type("text/x-opml").send(opml(sources, { title }));
  },
};
