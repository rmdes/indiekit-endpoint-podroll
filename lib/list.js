import { episodesOf, getId, getPodcasts } from "./podcasts.js";

const PAGE_SIZE = 20;

/** Ways to filter the list, and which podcasts each shows */
const FILTERS = {
  all: () => true,
  errors: ({ lastError }) => Boolean(lastError),
  list: ({ from }) => from === "list",
  own: ({ from }) => from === "own",
  hidden: ({ hidden }) => Boolean(hidden),
};

const getQuery = ({ status, q, page }) =>
  `?${new URLSearchParams({
    ...(status !== "all" && { status }),
    ...(q && { q }),
    ...(page > 1 && { page }),
  })}`;

/**
 * Get links to the pages of the list, for Indiekit’s pagination component
 * @param {number} page - Current page
 * @param {number} last - Last page
 * @param {object} filters - Filters in use
 * @returns {object} Links
 */
function getPages(page, last, filters) {
  if (last === 1) return {};

  const link = (number) => ({ href: getQuery({ ...filters, page: number }) });
  const shown = Array.from({ length: last }, (_, index) => index + 1).filter(
    (number) => number === 1 || number === last || Math.abs(number - page) <= 2,
  );
  return {
    ...(page > 1 && { previous: link(page - 1) }),
    ...(page < last && { next: link(page + 1) }),
    items: shown.flatMap((number, index) => [
      ...(index > 0 && number - shown[index - 1] > 1 ? [{ divider: true }] : []),
      { ...link(number), text: number, current: number === page },
    ]),
  };
}

/**
 * Get one page of the podcasts, by name
 * @param {Map} collections - Collections
 * @param {object} [query] - Query of the request: status, q and page
 * @returns {Promise<object>} Podcasts, and what the list can be filtered by
 */
export async function getList(collections, query = {}) {
  const status = Object.hasOwn(FILTERS, String(query.status)) ? query.status : "all";
  const q = typeof query.q === "string" ? query.q.trim() : "";

  const all = await getPodcasts(collections);
  const found = all.filter(({ title, xmlUrl }) =>
    `${title} ${xmlUrl}`.toLowerCase().includes(q.toLowerCase()),
  );
  const podcasts = found
    .filter((podcast) => FILTERS[status](podcast))
    .toSorted((a, b) => a.title.localeCompare(b.title));

  const last = Math.max(1, Math.ceil(podcasts.length / PAGE_SIZE));
  const asked = /^\d+$/.test(query.page) ? Number(query.page) : 1;
  const page = Math.min(Math.max(asked, 1), last);

  const episodes = collections.get("podrollEpisodes");
  return {
    podcasts: await Promise.all(
      podcasts.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(async (podcast) => {
        const filter = episodesOf(podcast);
        const [count, [latest]] = await Promise.all([
          episodes.countDocuments(filter),
          episodes.find(filter).sort({ published: -1 }).limit(1).toArray(),
        ]);
        return { ...podcast, id: getId(podcast.xmlUrl), count, latest };
      }),
    ),
    filters: Object.keys(FILTERS)
      .map((name) => ({
        name,
        count: found.filter((podcast) => FILTERS[name](podcast)).length,
        current: name === status,
        href: getQuery({ status: name, q }),
      }))
      .filter(({ name, count, current }) => count > 0 || current || name === "all"),
    pages: getPages(page, last, { status, q }),
    status,
    q,
    total: all.length,
  };
}
