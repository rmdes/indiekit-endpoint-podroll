import { getArtwork } from "../feeds.js";
import { getCollections, VISIBLE } from "../podcasts.js";

/**
 * Episodes API controller
 */
export const episodesController = {
  /**
   * List episodes
   * GET /api/episodes
   * Query params: limit, offset, source (filter by origin title)
   */
  async list(request, response) {
    try {
      const { application } = request.app.locals;
      const collections = getCollections(application);

      if (!collections) {
        return response.status(503).json({
          error: "Database not available",
        });
      }

      const limit = Math.min(parseInt(request.query.limit) || 50, 200);
      const offset = Math.max(parseInt(request.query.offset) || 0, 0);
      const source = request.query.source ? String(request.query.source) : null;

      const collection = collections.get("podrollEpisodes");

      // Build query
      const query = { ...VISIBLE };
      if (source) {
        // Not every database can search text: match the names of podcasts here
        const wanted = source.toLowerCase();
        const podcasts = await collections.get("podrollSources").find({}).toArray();
        const titles = podcasts
          .map(({ title }) => title)
          .filter((title) => title.toLowerCase().includes(wanted));
        query["origin.title"] = { $in: [source, ...titles] };
      }

      // Get total count
      const total = await collection.countDocuments(query);

      // Get episodes
      const episodes = await collection
        .find(query)
        .sort({ published: -1 })
        .limit(offset + limit)
        .toArray();

      const getImage = await getArtwork(collections);

      // Transform for API response
      const items = episodes.slice(offset).map((ep) => ({
        id: ep.id,
        title: ep.title,
        url: ep.url,
        published: ep.published,
        content: ep.content,
        author: ep.author,
        enclosure: ep.enclosure,
        image: getImage(ep),
        duration: ep.duration,
        podcast: ep.origin
          ? {
              title: ep.origin.title,
              url: ep.origin.htmlUrl,
              feedUrl: ep.origin.feedUrl,
            }
          : null,
      }));

      response.json({
        items,
        total,
        limit,
        offset,
        hasMore: offset + items.length < total,
      });
    } catch (error) {
      console.error("[Podroll] Episodes list error:", error);
      response.status(500).json({ error: error.message });
    }
  },

  /**
   * Get single episode
   * GET /api/episodes/:id
   */
  async get(request, response) {
    try {
      const { application } = request.app.locals;
      const collections = getCollections(application);

      if (!collections) {
        return response.status(503).json({
          error: "Database not available",
        });
      }

      const { id } = request.params;
      const collection = collections.get("podrollEpisodes");

      const episode = await collection.findOne({ id, ...VISIBLE });

      if (!episode) {
        return response.status(404).json({ error: "Episode not found" });
      }

      response.json({
        id: episode.id,
        title: episode.title,
        url: episode.url,
        published: episode.published,
        content: episode.content,
        author: episode.author,
        enclosure: episode.enclosure,
        image: (await getArtwork(collections))(episode),
        duration: episode.duration,
        podcast: episode.origin
          ? {
              title: episode.origin.title,
              url: episode.origin.htmlUrl,
              feedUrl: episode.origin.feedUrl,
            }
          : null,
        categories: episode.categories,
      });
    } catch (error) {
      console.error("[Podroll] Episode get error:", error);
      response.status(500).json({ error: error.message });
    }
  },
};
