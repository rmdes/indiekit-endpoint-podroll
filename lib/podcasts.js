import { createHash } from "node:crypto";

/**
 * The podcasts, in `podrollSources`: one document for each feed address
 *
 * `from` says who is in charge of a podcast: `list` for those at the address of
 * the subscriptions, usually FreshRSS, and `own` for those added in Indiekit. An
 * own podcast that turns up in FreshRSS is kept in `own` until it leaves again.
 */
const getCollection = (db) => db.collection("podrollSources");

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
 * @param {object} db - Database
 * @returns {Promise<object[]>} Podcasts
 */
export const getPodcasts = (db) => getCollection(db).find({}).toArray();

/**
 * Get a podcast by its identifier
 * @param {object} db - Database
 * @param {string} id - Identifier
 * @returns {Promise<object|undefined>} Podcast
 */
export const getPodcast = async (db, id) =>
  (await getPodcasts(db)).find(({ xmlUrl }) => getId(xmlUrl) === id);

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

const change = (db, xmlUrl, values) =>
  getCollection(db).updateOne({ xmlUrl }, { $set: values });

/**
 * Add podcasts to the own list. Those already there are left as they are.
 * @param {object} db - Database
 * @param {object[]} podcasts - Podcasts, from an OPML list or a feed
 * @returns {Promise<number>} How many were new
 */
export async function addPodcasts(db, podcasts) {
  const known = new Map((await getPodcasts(db)).map((each) => [each.xmlUrl, each]));
  let added = 0;

  for (const { title, xmlUrl, htmlUrl = "", category = "", type = "rss" } of podcasts) {
    const existing = known.get(xmlUrl);
    if (!existing) {
      await getCollection(db).insertOne({
        title, xmlUrl, htmlUrl, category, type,
        from: "own",
        order: known.size + added,
        addedAt: new Date().toISOString(),
      });
      added++;
    } else if (!existing.from) {
      // Stored before 1.3.0
      await change(db, xmlUrl, { from: "own" });
    }
  }

  return added;
}

/**
 * Change an own podcast, and the name its episodes show
 * @param {object} db - Database
 * @param {object} podcast - Podcast
 * @param {{title: string, htmlUrl: string, category: string}} values - New values
 */
export async function updatePodcast(db, { xmlUrl }, { title, htmlUrl, category }) {
  await change(db, xmlUrl, { title, htmlUrl, category });
  await db.collection("podrollEpisodes").updateMany(
    { via: "feed", "origin.feedUrl": xmlUrl },
    { $set: { "origin.title": title, "origin.htmlUrl": htmlUrl } },
  );
}

/**
 * Remove an own podcast and its episodes
 * @param {object} db - Database
 * @param {object} podcast - Podcast
 */
export async function removePodcast(db, { xmlUrl }) {
  await getCollection(db).deleteMany({ xmlUrl });
  await db.collection("podrollEpisodes").deleteMany({ via: "feed", "origin.feedUrl": xmlUrl });
  await db.collection("podrollMeta").deleteMany({ type: "feed", feedUrl: xmlUrl });
}

/**
 * Hide a podcast and its episodes from the public, or show them again
 * @param {object} db - Database
 * @param {object} podcast - Podcast
 * @param {boolean} hidden - Whether to hide it
 */
export async function setHidden(db, podcast, hidden) {
  await change(db, podcast.xmlUrl, { hidden });
  await db
    .collection("podrollEpisodes")
    .updateMany(episodesOf(podcast), { $set: { hidden } });
}

/**
 * Remember how reading the feed of a podcast went
 * @param {object} db - Database
 * @param {object} podcast - Podcast
 * @param {string|null} lastError - What went wrong, if anything
 */
export const setChecked = (db, { xmlUrl }, lastError) =>
  change(db, xmlUrl, { lastError, lastCheckedAt: new Date().toISOString() });

/**
 * Follow the list at the address of the subscriptions
 *
 * Podcasts are updated in place: a website that builds during a sync should not
 * find an empty list.
 * @param {object} db - Database
 * @param {object[]} listed - Podcasts on that list
 */
export async function followList(db, listed) {
  const known = await getPodcasts(db);
  const byUrl = new Map(known.map((podcast) => [podcast.xmlUrl, podcast]));

  // Versions before 1.2.0 could list a podcast twice
  if (byUrl.size < known.length) {
    const urls = known.map(({ xmlUrl }) => xmlUrl);
    const twice = urls.filter((url, index) => urls.indexOf(url) !== index);
    await getCollection(db).deleteMany({ xmlUrl: { $in: twice } });
    for (const url of twice) byUrl.delete(url);
  }

  const fetchedAt = new Date().toISOString();
  for (const [order, podcast] of listed.entries()) {
    const existing = byUrl.get(podcast.xmlUrl);
    const values = { ...podcast, from: "list", order, fetchedAt };
    if (!existing) {
      await getCollection(db).insertOne(values);
      continue;
    }
    if (existing.from === "own") {
      const { title, htmlUrl, category } = existing;
      values.own = { title, htmlUrl, category };
    }
    await change(db, podcast.xmlUrl, values);
    byUrl.delete(podcast.xmlUrl);
  }

  await leaveList(db, [...byUrl.values()].filter(({ from }) => from !== "own"));
}

/**
 * Let go of podcasts that are no longer on the list. Those that were on the own
 * list before go back to it.
 * @param {object} db - Database
 * @param {object[]} podcasts - Podcasts
 */
async function leaveList(db, podcasts) {
  for (const { xmlUrl, own } of podcasts) {
    if (own) await change(db, xmlUrl, { ...own, from: "own", own: null });
  }
  await getCollection(db).deleteMany({
    xmlUrl: { $in: podcasts.filter(({ own }) => !own).map(({ xmlUrl }) => xmlUrl) },
  });
}

/**
 * Stop following a list: there is no address any more
 * @param {object} db - Database
 */
export async function unfollowList(db) {
  const podcasts = await getPodcasts(db);
  await leaveList(db, podcasts.filter(({ from }) => from === "list"));

  // Stored before 1.3.0, without an address: nobody else is in charge of them
  for (const { xmlUrl } of podcasts.filter(({ from }) => !from)) {
    await change(db, xmlUrl, { from: "own" });
  }
}
