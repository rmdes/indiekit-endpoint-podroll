import { createHash } from "node:crypto";

/**
 * The podcasts, in `podrollSources`: one document for each feed address
 *
 * `from` says who is in charge of a podcast: `list` for those at the address of
 * the subscriptions, usually FreshRSS, and `own` for those added in Indiekit. An
 * own podcast that turns up in FreshRSS is kept in `own` until it leaves again.
 */
const getCollection = (collections) => collections.get("podrollSources");

/**
 * Get Indiekit’s collections, once there is a database behind them
 * @param {object} application - Indiekit application
 * @returns {Map|undefined} Collections
 */
export const getCollections = ({ collections }) =>
  collections?.get("podrollSources") ? collections : undefined;

/** Left out of a query for what the public may see */
export const VISIBLE = { hidden: { $ne: true } };

/**
 * Get an identifier for addresses in Indiekit
 * @param {string} xmlUrl - Address of the feed
 * @returns {string} Identifier
 */
export const getId = (xmlUrl) =>
  createHash("sha1").update(xmlUrl).digest("hex").slice(0, 16);

/**
 * Get every podcast
 * @param {Map} collections - Collections
 * @returns {Promise<object[]>} Podcasts
 */
export const getPodcasts = (collections) => getCollection(collections).find({}).toArray();

/**
 * Get a podcast by its identifier
 * @param {Map} collections - Collections
 * @param {string} id - Identifier
 * @returns {Promise<object|undefined>} Podcast
 */
export const getPodcast = async (collections, id) =>
  (await getPodcasts(collections)).find(({ xmlUrl }) => getId(xmlUrl) === id);

/**
 * Get the filter for the episodes of a podcast. FreshRSS keeps the address a
 * podcast had when an episode came out, so its name counts too.
 * @param {object} podcast - Podcast
 * @returns {object} Filter
 */
export const episodesOf = ({ xmlUrl, title, from }) =>
  from === "own"
    ? { "origin.feedUrl": xmlUrl }
    : { $or: [{ "origin.feedUrl": xmlUrl }, { "origin.title": title }] };

/**
 * Get a function that says whether an episode is from a hidden podcast
 * @param {object[]} podcasts - Podcasts
 * @returns {(episode: object) => boolean} Function
 */
export const getIsHidden = (podcasts) => {
  const hidden = podcasts.filter((podcast) => podcast.hidden);
  const urls = new Set(hidden.map(({ xmlUrl }) => xmlUrl));
  const titles = new Set(hidden.filter(({ from }) => from !== "own").map(({ title }) => title));
  return ({ origin }) => urls.has(origin?.feedUrl) || titles.has(origin?.title);
};

const change = (collections, xmlUrl, values) =>
  getCollection(collections).updateOne({ xmlUrl }, { $set: values });

/**
 * Add podcasts to the own list. Those already there are left as they are.
 * @param {Map} collections - Collections
 * @param {object[]} podcasts - Podcasts, from an OPML list or a feed
 * @returns {Promise<number>} How many were new
 */
export async function addPodcasts(collections, podcasts) {
  const known = new Map((await getPodcasts(collections)).map((each) => [each.xmlUrl, each]));
  let added = 0;

  for (const { title, xmlUrl, htmlUrl = "", category = "", type = "rss" } of podcasts) {
    const existing = known.get(xmlUrl);
    if (!existing) {
      await getCollection(collections).insertOne({
        title, xmlUrl, htmlUrl, category, type,
        from: "own",
        order: known.size + added,
        addedAt: new Date().toISOString(),
      });
      added++;
    } else if (!existing.from) {
      // Stored before 1.3.0
      await change(collections, xmlUrl, { from: "own" });
    }
  }

  return added;
}

/**
 * Change an own podcast, and the name its episodes show
 * @param {Map} collections - Collections
 * @param {object} podcast - Podcast
 * @param {{title: string, htmlUrl: string, category: string}} values - New values
 */
export async function updatePodcast(collections, { xmlUrl }, { title, htmlUrl, category }) {
  await change(collections, xmlUrl, { title, htmlUrl, category });
  await collections.get("podrollEpisodes").updateMany(
    { via: "feed", "origin.feedUrl": xmlUrl },
    { $set: { "origin.title": title, "origin.htmlUrl": htmlUrl } },
  );
}

/**
 * Remove an own podcast and its episodes
 * @param {Map} collections - Collections
 * @param {object} podcast - Podcast
 */
export async function removePodcast(collections, { xmlUrl }) {
  await getCollection(collections).deleteMany({ xmlUrl });
  await collections.get("podrollEpisodes").deleteMany({ via: "feed", "origin.feedUrl": xmlUrl });
  await collections.get("podrollMeta").deleteMany({ type: "feed", feedUrl: xmlUrl });
}

/**
 * Hide a podcast and its episodes from the public, or show them again
 * @param {Map} collections - Collections
 * @param {object} podcast - Podcast
 * @param {boolean} hidden - Whether to hide it
 */
export async function setHidden(collections, podcast, hidden) {
  await change(collections, podcast.xmlUrl, { hidden });
  await collections
    .get("podrollEpisodes")
    .updateMany(episodesOf(podcast), { $set: { hidden } });
}

/**
 * Remember how reading the feed of a podcast went
 * @param {Map} collections - Collections
 * @param {object} podcast - Podcast
 * @param {string|null} lastError - What went wrong, if anything
 */
export const setChecked = (collections, { xmlUrl }, lastError) =>
  change(collections, xmlUrl, { lastError, lastCheckedAt: new Date().toISOString() });

/**
 * Remember the picture of a podcast
 * @param {Map} collections - Collections
 * @param {object} podcast - Podcast
 * @param {string} [image] - Address of the picture, if it has one
 */
export const setImage = (collections, { xmlUrl }, image) =>
  change(collections, xmlUrl, {
    image: image ?? null,
    imageCheckedAt: new Date().toISOString(),
  });

/**
 * Follow the list at the address of the subscriptions
 *
 * Podcasts are updated in place: a website that builds during a sync should not
 * find an empty list.
 * @param {Map} collections - Collections
 * @param {object[]} listed - Podcasts on that list
 */
export async function followList(collections, listed) {
  const known = await getPodcasts(collections);
  const byUrl = new Map(known.map((podcast) => [podcast.xmlUrl, podcast]));

  // Versions before 1.2.0 could list a podcast twice
  if (byUrl.size < known.length) {
    const urls = known.map(({ xmlUrl }) => xmlUrl);
    const twice = urls.filter((url, index) => urls.indexOf(url) !== index);
    await getCollection(collections).deleteMany({ xmlUrl: { $in: twice } });
    for (const url of twice) byUrl.delete(url);
  }

  const fetchedAt = new Date().toISOString();
  for (const [order, podcast] of listed.entries()) {
    const existing = byUrl.get(podcast.xmlUrl);
    const values = { ...podcast, from: "list", order, fetchedAt };
    if (!existing) {
      await getCollection(collections).insertOne(values);
      continue;
    }
    if (existing.from === "own") {
      const { title, htmlUrl, category } = existing;
      values.own = { title, htmlUrl, category };
    }
    await change(collections, podcast.xmlUrl, values);
    byUrl.delete(podcast.xmlUrl);
  }

  await leaveList(collections, [...byUrl.values()].filter(({ from }) => from !== "own"));
}

/**
 * Let go of podcasts that are no longer on the list. Those that were on the own
 * list before go back to it.
 * @param {Map} collections - Collections
 * @param {object[]} podcasts - Podcasts
 */
async function leaveList(collections, podcasts) {
  for (const { xmlUrl, own } of podcasts) {
    if (own) await change(collections, xmlUrl, { ...own, from: "own", own: null });
  }
  await getCollection(collections).deleteMany({
    xmlUrl: { $in: podcasts.filter(({ own }) => !own).map(({ xmlUrl }) => xmlUrl) },
  });
}

/**
 * Stop following a list: there is no address any more
 * @param {Map} collections - Collections
 */
export async function unfollowList(collections) {
  const podcasts = await getPodcasts(collections);
  await leaveList(collections, podcasts.filter(({ from }) => from === "list"));

  // Stored before 1.3.0, without an address: nobody else is in charge of them
  for (const { xmlUrl } of podcasts.filter(({ from }) => !from)) {
    await change(collections, xmlUrl, { from: "own" });
  }
}
