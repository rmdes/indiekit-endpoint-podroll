import { findPodcast } from "../discover.js";
import { checkFeed } from "../feeds.js";
import { getList } from "../list.js";
import { parseOpml } from "../opml.js";
import {
  addPodcasts,
  getCollections,
  getId,
  getPodcast,
  getPodcasts,
  removePodcast,
  setHidden,
  updatePodcast,
} from "../podcasts.js";
import { getWebUrl } from "../request.js";
import { getOptions, inTurn, runSync } from "../sync.js";
import { getMessage, setMessage } from "./flash.js";

const MAX_FILE_SIZE = 1_048_576;

const getStored = (request) => getCollections(request.app.locals.application);
const getConfig = (request) => request.app.locals.application.podrollConfig;
const goHome = (request, response) => response.redirect(`${request.baseUrl}/`);
const asText = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * Wrap an action on one podcast: find it, and leave the request to Indiekit,
 * which answers 404, when it is not there or not on the own list
 * @param {Function} action - Action
 * @param {boolean} [isOwn] - Only for podcasts of the own list
 * @returns {Function} Controller
 */
const forPodcast = (action, isOwn) => async (request, response, next) => {
  const collections = getStored(request);
  const podcast = collections && (await getPodcast(collections, request.params.id));
  if (!podcast || (isOwn && podcast.from !== "own")) return next();
  return action(request, response, podcast, collections);
};

const hide = (hidden) =>
  forPodcast(async (request, response, podcast, collections) => {
    await inTurn(() => setHidden(collections, podcast, hidden));
    setMessage(request, "success", hidden ? "hidden" : "shown", { title: podcast.title });
    goHome(request, response);
  });

export const podcastsController = {
  /**
   * The podcasts, with filters
   * GET /
   */
  async list(request, response) {
    const collections = getStored(request);
    const options = collections ? await getOptions(collections, getConfig(request)) : {};
    const list = collections
      ? await getList(collections, request.query)
      : { podcasts: [], filters: [], pages: {}, total: 0 };

    response.render("podroll-podcasts", {
      title: request.__("podroll.title"),
      ...list,
      lastSync: collections && (await collections.get("podrollMeta").findOne({ key: "lastSync" })),
      hasFreshRss: Boolean(options.episodesUrl),
      mountPath: request.baseUrl,
      ...getMessage(request),
    });
  },

  /**
   * Form to add a podcast
   * GET /podcasts/new
   */
  newForm(request, response) {
    response.render("podroll-podcast-new", {
      title: request.__("podroll.add"),
      parent: { text: request.__("podroll.title"), href: `${request.baseUrl}/` },
      url: asText(request.query.url),
      mountPath: request.baseUrl,
      ...getMessage(request),
    });
  },

  /**
   * Add a podcast, from the address of its feed or website
   * POST /podcasts
   */
  async create(request, response) {
    const collections = getStored(request);
    const { fetchTimeout } = getConfig(request);
    const url = getWebUrl(request.body?.url);
    const refuse = (key, values) => {
      setMessage(request, "error", key, values);
      const query = new URLSearchParams({ url: asText(request.body?.url) });
      response.redirect(`${request.baseUrl}/podcasts/new?${query}`);
    };
    if (!url) return refuse("addInvalid");

    let podcast;
    try {
      podcast = await findPodcast(url, fetchTimeout);
    } catch (error) {
      return refuse("addFailed", { error: error.message });
    }
    if (!podcast) return refuse("addNoFeed");

    const { title, xmlUrl, htmlUrl } = podcast;
    const added = await inTurn(async () => {
      if ((await addPodcasts(collections, [{ title, xmlUrl, htmlUrl: getWebUrl(htmlUrl) }])) === 0) {
        return false;
      }
      await checkFeed(collections, await getPodcast(collections, getId(xmlUrl)), fetchTimeout);
      return true;
    });
    if (!added) {
      const known = (await getPodcasts(collections)).find((each) => each.xmlUrl === xmlUrl);
      return refuse("addKnown", { title: known.title });
    }

    setMessage(request, "success", "added", { title });
    goHome(request, response);
  },

  /**
   * Add the podcasts in an OPML file
   * POST /import
   */
  async importFile(request, response) {
    const collections = getStored(request);
    const file = [request.files?.opmlFile].flat()[0];
    const refuse = (key) => {
      setMessage(request, "error", key);
      response.redirect(`${request.baseUrl}/sources`);
    };

    if (!file) return refuse("opmlFileMissing");
    if (!/\.(opml|xml)$/i.test(file.name) && !/xml/i.test(file.mimetype)) {
      return refuse("opmlFileInvalidType");
    }
    if (file.size > MAX_FILE_SIZE) return refuse("opmlFileTooLarge");

    const podcasts = await parseOpml(file.data.toString("utf8")).catch(() => []);
    if (podcasts.length === 0) return refuse("opmlFileInvalidContent");

    const added = await inTurn(() => addPodcasts(collections, podcasts));
    // Reading every podcast can take a while: the list shows how it went
    runSync(collections, getConfig(request)).catch((error) =>
      console.error("[Podroll] Sync failed:", error.message),
    );
    setMessage(request, "success", "imported", {
      added,
      known: podcasts.length - added,
    });
    goHome(request, response);
  },

  /**
   * Form to edit an own podcast
   * GET /podcasts/:id
   */
  edit: forPodcast((request, response, podcast) => {
    response.render("podroll-podcast-edit", {
      title: podcast.title,
      parent: { text: request.__("podroll.title"), href: `${request.baseUrl}/` },
      podcast,
      id: request.params.id,
      mountPath: request.baseUrl,
      ...getMessage(request),
    });
  }, true),

  /**
   * Save an own podcast
   * POST /podcasts/:id
   */
  update: forPodcast(async (request, response, podcast, collections) => {
    const title = asText(request.body?.title);
    const htmlUrl = getWebUrl(request.body?.htmlUrl) ?? "";
    if (!title || (asText(request.body?.htmlUrl) && !htmlUrl)) {
      setMessage(request, "error", "editInvalid");
      return response.redirect(`${request.baseUrl}/podcasts/${request.params.id}`);
    }

    const category = asText(request.body?.category);
    await inTurn(() => updatePodcast(collections, podcast, { title, htmlUrl, category }));
    setMessage(request, "success", "updated", { title });
    goHome(request, response);
  }, true),

  /**
   * Remove an own podcast and its episodes
   * POST /podcasts/:id/remove
   */
  remove: forPodcast(async (request, response, podcast, collections) => {
    await inTurn(() => removePodcast(collections, podcast));
    setMessage(request, "success", "removed", { title: podcast.title });
    goHome(request, response);
  }, true),

  /** POST /podcasts/:id/hide */
  hide: hide(true),

  /** POST /podcasts/:id/show */
  show: hide(false),

  /**
   * Read the feed of a podcast now
   * POST /podcasts/:id/refresh
   */
  refresh: forPodcast(async (request, response, podcast, collections) => {
    const { fetchTimeout } = getConfig(request);
    const { title } = podcast;
    const error = await inTurn(() => checkFeed(collections, podcast, fetchTimeout, true));
    if (error) setMessage(request, "error", "refreshFailed", { title, error });
    else setMessage(request, "success", "refreshed", { title });
    goHome(request, response);
  }),
};
